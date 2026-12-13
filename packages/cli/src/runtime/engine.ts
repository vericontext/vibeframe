/**
 * The job engine: runs durable jobs from the job store, one writer, bounded
 * concurrency.
 *
 * A request becomes a job only after the execution contract accepts it
 * (`prepareOperation`); an idempotency key with the same request returns
 * the job it already names. Queued jobs start oldest first while fewer than
 * `concurrency` jobs hold an active state; of those, at most
 * `localConcurrency` may be local jobs, and a local job over that limit
 * stays queued while a later remote job may still start.
 *
 * A sync operation runs inside the engine (`running`) to its receipt. An
 * async one (`video.generate`) is submitted once: `submitting` is persisted
 * before the provider is called, the provider's job handle is persisted in
 * the move to `waiting_external` before anything else happens, and the
 * submit makes exactly one HTTP attempt (`withSingleAttempt`). A submit
 * whose outcome is unknown (a timeout, a dropped connection, a 5xx, or a
 * crash before the handle was stored) lands in `unknown_external_state`
 * and is never retried on its own. Waiting jobs are polled each tick with
 * the stored handle; a finished one is downloaded into the artifact store,
 * checked against the size and digest the provider declared, copied to the
 * requested output, its take settled once, and its receipt built.
 *
 * The execution policy is decided by `prepareOperation` (the contract's one
 * enforcement point) at submit, at every dispatch and at retry, so a policy
 * changed since submit refuses at dispatch before any provider request. A
 * job the policy holds for approval starts in `waiting_approval` and is
 * sent only after `approve`. Under a spend limit a priced paid job reserves
 * its estimate in the same store commit that creates it (or retries it),
 * and each attempt's reservation is closed in the same commit as the state
 * that ends it: settled at the reported charge (`confirmed`) or the
 * estimate (`committed`) when the provider may have billed, released when
 * nothing was sent or the provider confirmed there is no charge, and kept
 * while the outcome is unknown. Each tick also ends jobs that ran past the
 * policy's maximum duration.
 *
 * A job a workflow step submits is tagged with its run and step, and when
 * the run has a budget its priced estimate is reserved under that ceiling
 * too, in the same commit, with or without a policy spend limit.
 *
 * Every job records how its provider was chosen (the routing decision
 * prepareOperation returns) and its receipt carries the same decision. A
 * routed job (a request with a routing member that names no provider)
 * whose attempt fails with a retryable provider error that cannot have
 * been billed (a retryable kind outside AMBIGUOUS_KINDS) falls back to the
 * next eligible candidate: the contract decides again with the tried
 * providers excluded, and one store commit releases the failed attempt's
 * hold and reserves the candidate's estimate. It does not fall back when
 * that estimate does not fit the remaining budget (the job fails with
 * BUDGET_EXCEEDED and nothing reaches the candidate) or no candidate is
 * left; a candidate the policy holds for approval waits for it. An
 * ambiguous kind keeps its handling (the provider may have billed it), and
 * a request that named its provider is never moved to another.
 *
 * A request with an outcome contract (execution/outcome.ts) runs a
 * bounded improvement loop here, decided in one place (`afterAttempt`)
 * whenever an attempt ends. The attempt's evidence is appended and its
 * reservation settled as for any job; then, in this order: the outcome is
 * met (the job completes); the attempt limit is reached (the contract's
 * attempts.max, the policy's maxAttempts); a routed job falls back on a
 * provider error as above; the failure is not retryable (a non-retryable
 * provider error kind, an ambiguous one on a remote provider, a policy or
 * local failure, or a requirement the request's own parameter rules out);
 * the attempt failed exactly as the one before it (stalled); the next
 * attempt's estimate does not fit what remains of the contract's spend
 * limit. Otherwise the same request (never rewritten) is priced and
 * checked again, and one store commit settles this attempt, reserves the
 * next and moves the job to queued (or waiting_approval) with reason
 * `improve`, before anything is sent. A stopped loop ends the job
 * `completed` only with a completed receipt; otherwise `failed`, with
 * OUTCOME_UNMET for a partial receipt or the execution error, and the
 * receipt records every attempt's evidence and the stop reason.
 *
 * Nothing here sleeps: the runtime calls `tick()` on its interval, and
 * tests call `tick()` and `idle()` themselves.
 */

import { randomBytes } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import {
  ProviderError,
  isProviderError,
  priceRecord,
  recordUsage,
  withSingleAttempt,
  type VideoDownload,
  type VideoGenerator,
  type VideoJob,
  type VideoJobState,
  type VideoUsage,
  type ProviderErrorKind,
} from "@vibeframe/ai-providers";

import { executeVideoGenerate, type VideoGenerateResult } from "../commands/ai-video.js";
import { openWorkspaceVideoGenerator } from "../commands/_shared/video-jobs.js";
import { failureFromError, jobError, notFoundError, policyError, providerFailure, routingError, type StructuredError } from "../commands/output.js";
import { mimeForExtension } from "../execution/artifacts.js";
import { executionModeOf, getCapability } from "../execution/capabilities.js";
import type { Artifact, CallerContext, ExecutionContext, ExecutionRequest, Receipt, ReceiptAccounting, ReceiptCost } from "../execution/contract.js";
import {
  buildReceipt,
  newExecutionId,
  prepareOperation,
  receiptAccounting,
  resolveFileParam,
  takeCommandFor,
  writeRootOf,
  type Outcome,
  type PreparedOperation,
  type ReceiptOutcomeOptions,
} from "../execution/execute.js";
import {
  VERDICT_ORDER,
  attemptLimit,
  parseAspectRatio,
  type AttemptCost,
  type AttemptEvidence,
  type OutcomeCheck,
  type OutcomeContract,
  type StopDetail,
  type StopReason,
} from "../execution/outcome.js";
import { ASPECT_RATIO_TOLERANCE, DURATION_TOLERANCE_SEC } from "../execution/outcome-validate.js";
import type { RoutingDecision, RoutingFallbackStep, RoutingRequest } from "../execution/routing.js";
import { ARTIFACT_INTEGRITY_FAILED, ArtifactIntegrityError, artifactPath, putArtifact, sweepTemp, type ArtifactRef } from "../jobs/artifact-store.js";
import { ACTIVE_STATES, type JobState } from "../jobs/states.js";
import {
  JobStoreError,
  hashJobRequest,
  type Job,
  type JobArtifact,
  type JobError,
  type JobOutcomeState,
  type JobPatch,
  type JobRequest,
  type JobStore,
  type JobVia,
  type ReserveRequest,
  type TransitionBudget,
} from "../jobs/store.js";
import type { BudgetSnapshot, CostEstimate, PolicyDecision, Reservation } from "../policy/accounting.js";
import { ZERO, add, compare, formatUsd, fromEstimatorUsd, parseUsd, sub } from "../policy/money.js";
import { evaluatePolicy, loadPolicy, type ExecutionPolicy } from "../policy/policy.js";
import { settleSubmittedTake } from "../takes/settle.js";
import { globalTakeStore, hashFile, listTakes, readTake, takeStoreFor, type Take } from "../takes/take.js";
import { ApiKeyError } from "../utils/api-key-error.js";
import { confinedTarget, confirmLanded, occupied } from "../utils/path-confine.js";
import { MAX_STEP_ATTEMPTS } from "../workflow/types.js";

export const RUNTIME_INTERRUPTED = "RUNTIME_INTERRUPTED";
export const EXTERNAL_STATE_UNKNOWN = "EXTERNAL_STATE_UNKNOWN";
export const ARTIFACT_DOWNLOAD_FAILED = "ARTIFACT_DOWNLOAD_FAILED";
export const OUTPUT_DELIVERY_FAILED = "OUTPUT_DELIVERY_FAILED";
export const PROVIDER_JOB_FAILED = "PROVIDER_JOB_FAILED";
/** The error of a job someone rejected while it waited for approval. */
export const JOB_REJECTED = "JOB_REJECTED";
/** The error of a job whose artifacts are whole but miss its outcome contract when its loop stops. */
export const OUTCOME_UNMET = "OUTCOME_UNMET";

/**
 * Failures after the provider finished the job. `job retry` on one goes
 * back to `waiting_external` and collects again from the same external id;
 * it never submits again.
 */
const RECOLLECT_CODES: ReadonlySet<string> = new Set([ARTIFACT_INTEGRITY_FAILED, ARTIFACT_DOWNLOAD_FAILED, OUTPUT_DELIVERY_FAILED]);

/** Submit errors after which the provider may still have the request: it may run and bill it. */
const AMBIGUOUS_KINDS: ReadonlySet<string> = new Set(["timeout", "network", "provider"]);

/** True when the provider error taxonomy marks `kind` retryable (a pause or another provider may succeed). */
function retryableKind(kind: string): boolean {
  return new ProviderError({ kind: kind as ProviderErrorKind, provider: "", message: "" }).retryable;
}

/**
 * Failures of an attempt under an outcome contract that another attempt of
 * the same request may not repeat: an output that is not whole media, one
 * that failed technical validation, and a provider job the provider
 * reported failed (with no non-retryable kind).
 */
const IMPROVABLE_CODES: ReadonlySet<string> = new Set(["INTEGRITY_FAILED", "VALIDATION_FAILED", PROVIDER_JOB_FAILED]);

/** A cost of nothing: an attempt that sent nothing billable. */
const NO_CHARGE: ReceiptCost = { usd: 0, currency: "USD", basis: "none", verified: false };

/** The states a poll advances. */
const POLLED_STATES: readonly JobState[] = ["waiting_external", "cancel_requested", "collecting"];

export interface JobSubmitInput {
  operation: string;
  params?: Record<string, unknown>;
  /** Relative paths in params resolve against this directory. */
  cwd: string;
  via: JobVia;
  idempotencyKey?: string;
  /** The caller's own reference, kept on the job. A replay returns the existing job as it is. */
  correlationId?: string;
  /**
   * The caller context, stored on the job verbatim and copied to its
   * receipt; never read otherwise. Its correlation id is the job's when
   * `correlationId` is not given. A replay returns the first job's.
   */
  caller?: CallerContext;
  /**
   * The workflow run and step submitting the job, and the run's budget
   * (decimal-string USD, or null for none). Set only by the in-process
   * workflow orchestrator; the runtime's wire `submit` does not accept it.
   */
  workflow?: { runId: string; stepId: string; budgetUsd: string | null };
  /**
   * How to choose the provider when the params name none: checked by the
   * contract (an invalid member refuses the submit), kept on the job's
   * request (and in its hash), and decided again at dispatch and retry.
   */
  routing?: RoutingRequest;
  /**
   * What the artifact must be, how many attempts may try to meet it and
   * what they may cost together: checked by the contract (a malformed one
   * refuses the submit), kept on the job's request (and in its hash), and
   * enforced by the engine's improvement loop.
   */
  outcome?: OutcomeContract;
}

export type EngineResult<T> = ({ ok: true } & T) | { ok: false; failure: StructuredError };

export interface JobEngineHooks {
  /** A sync job moved to running and is about to run. */
  beforeRun?(job: Job): void | Promise<void>;
  /** The provider accepted an async job; its handle is not persisted yet. */
  onAccepted?(job: Job, handle: VideoJob): void | Promise<void>;
}

export interface JobEngineOptions {
  store: JobStore;
  stateDir: string;
  /** How many jobs may hold an active state at once. */
  concurrency: number;
  /**
   * How many of those may be local jobs (an operation that runs on this
   * machine, or a local provider) at once; a queued local job over it waits
   * while later remote jobs still start. Default: `concurrency`.
   */
  localConcurrency?: number;
  /** How often the runtime ticks the engine (and so polls waiting jobs). */
  pollIntervalMs: number;
  /**
   * Open a provider for a job's poll or cancel. `cwd` is the job's
   * workspace: its key, not the runtime's, is the one used.
   */
  openGenerator?: (provider: string, cwd: string) => Promise<VideoGenerator>;
  now?: () => Date;
  hooks?: JobEngineHooks;
  log?: (message: string) => void;
  /**
   * Called when a job's task finishes and after an approve, reject, cancel
   * or retry changed a job, so a workflow orchestrator can advance without
   * waiting for the next tick.
   */
  onJobChange?: () => void;
  /**
   * The directories an `http` job's file parameters may name besides its
   * workspace and (for inputs) the artifact store. None: only those two.
   */
  allowedRoots?: string[];
  /** The runtime's id (see `jobs/paths.ts`), stamped on every receipt the engine builds. None: receipts carry no runtime. */
  runtimeId?: string;
}

export interface RecoveryAction {
  jobId: string;
  from: JobState;
  to: JobState;
  reason: string;
}

export interface RecoveryReport {
  actions: RecoveryAction[];
  /** Jobs whose polling resumes with the stored handle. */
  resumed: string[];
  /** Staged artifact files a crash left behind and that were removed. */
  sweptTemp: number;
  /** Jobs whose submitted take was recorded but not yet linked when the runtime stopped, and is linked now. */
  linkedTakes: string[];
}

export interface JobEngine {
  readonly concurrency: number;
  /** How many local jobs may hold an active state at once (at most `concurrency`). */
  readonly localConcurrency: number;
  readonly pollIntervalMs: number;
  submit(input: JobSubmitInput): Promise<EngineResult<{ job: Job; replay: boolean }>>;
  cancel(jobId: string): Promise<EngineResult<{ job: Job }>>;
  retry(jobId: string, options?: { acknowledgeUnknown?: boolean }): Promise<EngineResult<{ job: Job }>>;
  /** Send a job that waits for approval: it moves to queued, its reservation still held. */
  approve(jobId: string, via: JobVia): Promise<EngineResult<{ job: Job }>>;
  /** End a job that waits for approval without sending it; its reservation is released. */
  reject(jobId: string, via: JobVia, reason?: string): Promise<EngineResult<{ job: Job }>>;
  /** Where the shared budget stands against the policy's spend limit (no limit when none is set or the policy cannot be read). */
  budget(): BudgetSnapshot;
  /** Reconcile what a stopped runtime left in flight. Run once, before the first tick. */
  recover(): Promise<RecoveryReport>;
  /** Start queued jobs into free slots. */
  schedule(): void;
  /** One round: start queued jobs and poll every waiting job that is not busy. */
  tick(): Promise<void>;
  /** Resolve once no work is in flight. */
  idle(): Promise<void>;
  /** Stop starting work and wait for what is in flight. */
  drain(): Promise<void>;
  /** Stop at once: in-flight work bails before its next write, as a crash would leave it. */
  halt(): void;
}

class Halted extends Error {
  constructor() {
    super("The job engine was halted");
  }
}

function jobErrorOf(failure: StructuredError): JobError {
  return { code: failure.code, message: failure.error, ...(failure.errorKind ? { kind: failure.errorKind } : {}) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mayHaveBilled(jobId: string, provider: string | null, detail: string): JobError {
  const who = provider ?? "The provider";
  return {
    code: EXTERNAL_STATE_UNKNOWN,
    message:
      `${who} may have accepted this request and may bill it, but no job id came back (${detail}). ` +
      `The runtime does not submit it again on its own. Check the provider's dashboard, then run \`vibe job retry ${jobId} --acknowledge-unknown\` to submit a new request.`,
  };
}

function reportedCost(usage: VideoUsage): ReceiptCost | undefined {
  const usd = priceRecord({ ...usage, at: Date.now() });
  return usd === undefined ? undefined : { usd: Number(usd.toFixed(6)), currency: "USD", basis: "reported", verified: true };
}

/** The decision recorded for a job no policy restricted. */
const NO_POLICY: PolicyDecision = { outcome: "allowed", rules: [] };

/** The workflow run a job draws on, with the run's own budget when it has one. */
interface RunBudget {
  runId: string;
  budgetUsd: string | null;
}

/**
 * What a new attempt holds against the budget: its estimate, when a spend
 * limit is set or the job belongs to a workflow run with a budget, and the
 * estimate is a known amount above zero. The shared limit is the policy's
 * (null when it sets none); the group limit is the run's budget. Unpriced
 * and free work reserves nothing.
 */
function reservationFor(estimate: CostEstimate, policy: ExecutionPolicy | null, run?: RunBudget): ReserveRequest | undefined {
  const limit = policy?.maxSpendUsd;
  const group = run && run.budgetUsd !== null ? { id: run.runId, limit: run.budgetUsd } : undefined;
  if (limit === undefined && group === undefined) return undefined;
  if (estimate.status !== "estimated" || estimate.usd === undefined) return undefined;
  if (compare(parseUsd(estimate.usd), ZERO) <= 0) return undefined;
  return { usd: estimate.usd, limit: limit ?? null, ...(group ? { group } : {}) };
}

/** The store's budget refusal as the structured policy error, amounts as decimal strings. */
function budgetExceeded(error: JobStoreError, operation: string): StructuredError {
  const data = error.data ?? {};
  const scope = data.scope === "workflow" ? "workflow" : "shared";
  const where = scope === "workflow" ? `the remaining budget of workflow run ${String(data.runId)}` : "the remaining budget";
  return policyError(
    "BUDGET_EXCEEDED",
    `${operation} was not accepted: its estimate of $${String(data.estimate)} does not fit in ${where} of $${String(data.remaining)} (limit $${String(data.limit)}).`,
    scope === "workflow"
      ? "Raise the workflow's budget, or wait for its running steps to settle or release their reservations."
      : "Wait for running jobs to settle or release their reservations, or raise maxSpendUsd with 'vibe policy set'.",
    {
      estimateUsd: data.estimate,
      remainingUsd: data.remaining,
      limitUsd: data.limit,
      operation,
      scope,
      ...(typeof data.runId === "string" ? { runId: data.runId } : {}),
    },
  );
}

/** The amount the job's current attempt holds against the budget, if it holds one. */
function heldBy(job: Job): string | undefined {
  return job.reservation?.state === "reserved" ? job.reservation.usd : undefined;
}

/** The charge a provider reported or that was metered, as a decimal string; undefined for an estimate or no figure. */
function reportedCharge(cost: ReceiptCost | null | undefined): string | undefined {
  if (!cost || (cost.basis !== "reported" && cost.basis !== "metered")) return undefined;
  return formatUsd(fromEstimatorUsd(cost.usd));
}

/** Close the reservation of an attempt that finished its work: at the reported charge, else at the estimate it held. */
function settleFinished(job: Job, cost: ReceiptCost | null | undefined): CloseBudget {
  const charged = reportedCharge(cost);
  if (charged !== undefined) return { settle: { usd: charged, status: "confirmed" } };
  const held = heldBy(job);
  return held === undefined ? { release: true } : { settle: { usd: held, status: "committed" } };
}

/**
 * Close the reservation of an attempt that failed or was cancelled: a
 * reported charge above zero is spend; when the provider may have billed
 * without saying so, the estimate held is committed; otherwise nothing was
 * charged and the hold is released.
 */
function settleUnfinished(job: Job, cost: ReceiptCost | null | undefined, mayHaveBeenBilled: boolean): CloseBudget {
  const charged = reportedCharge(cost);
  if (charged !== undefined && compare(parseUsd(charged), ZERO) > 0) return { settle: { usd: charged, status: "confirmed" } };
  const held = heldBy(job);
  if (mayHaveBeenBilled && held !== undefined) return { settle: { usd: held, status: "committed" } };
  return { release: true };
}

/**
 * The refusal of a job whose request the policy now holds for approval but
 * that nobody approved: the policy changed after it was queued. Retrying it
 * submits it again, to wait for approval.
 */
function unapproved(job: Job, decision: PolicyDecision, operation: string): StructuredError | undefined {
  if (decision.outcome !== "approval_required" || job.policy?.approvedBy) return undefined;
  return policyError(
    "APPROVAL_REQUIRED",
    `The policy now requires approval for job ${job.id} (${operation}), which was queued without it; nothing was sent.`,
    `Retry it to wait for approval: vibe job retry ${job.id}`,
    { jobId: job.id },
  );
}

/**
 * What a run that finished after its job ended still adds to settled spend:
 * the charge it reported or metered, less what the job's end already
 * settled (the estimate it committed, if any). Undefined when nothing is
 * added: no reported charge (an estimate is not spend without a hold), or a
 * charge no higher than what is settled. Never lowers settled spend, since
 * the ledger only grows.
 */
export function lateCharge(job: Pick<Job, "reservation">, cost: ReceiptCost | null | undefined): string | undefined {
  const charged = reportedCharge(cost);
  if (charged === undefined) return undefined;
  const settled = job.reservation && (job.reservation.state === "committed" || job.reservation.state === "confirmed") ? parseUsd(job.reservation.usd) : ZERO;
  const extra = sub(parseUsd(charged), settled);
  return compare(extra, ZERO) > 0 ? formatUsd(extra) : undefined;
}

/** Keep the hold of a job the provider may still bill, settled at its estimate. */
function commitHeld(job: Job): TransitionBudget | undefined {
  const held = heldBy(job);
  return held === undefined ? undefined : { settle: { usd: held, status: "committed" } };
}

/**
 * The accounting a job's receipt carries: the policy decision, the
 * reservation as the budget step about to be committed leaves it, and the
 * final cost status. A settled reservation states the settled amount; an
 * unpriced request with no reported charge stays `unknown`, with no amount.
 */
function accountingFor(job: Job, cost: ReceiptCost, budget: TransitionBudget): ReceiptAccounting {
  const decision = job.policy ?? NO_POLICY;
  const held = heldBy(job);
  let reservation: Reservation | null = null;
  if (held !== undefined) {
    const state = "settle" in budget ? budget.settle.status : "release" in budget ? "released" : "reserved";
    reservation = { usd: held, state };
  }
  if (held !== undefined && "settle" in budget) {
    return { policy: decision, reservation, cost: { status: budget.settle.status, usd: formatUsd(parseUsd(budget.settle.usd)), basis: cost.basis } };
  }
  if (job.estimate?.status === "unknown" && reportedCharge(cost) === undefined) {
    return { policy: decision, reservation, cost: { status: "unknown", basis: cost.basis } };
  }
  return receiptAccounting(decision, reservation, cost);
}

function withAccounting(receipt: Receipt, accounting: ReceiptAccounting): Receipt {
  return { ...receipt, accounting };
}

/** When the job's current attempt started work (left the queue), in ms since the epoch. */
function attemptStartedAt(job: Job): number {
  const entry = [...job.history].reverse().find((h) => h.attempt === job.attempts && (h.to === "running" || h.to === "submitting"));
  return Date.parse(entry?.at ?? job.updatedAt);
}

function maxDurationError(jobId: string, seconds: number, ending: string): JobError {
  return {
    code: "POLICY_DENIED",
    message: `Job ${jobId} ran longer than the policy allows (rule max_duration: ${seconds} s); ${ending}`,
  };
}

/** The execution request a job runs: its operation, params, routing member and outcome contract. */
function requestOf({ operation, params, routing, outcome }: JobRequest): ExecutionRequest {
  return { operation, params, ...(routing !== undefined ? { routing } : {}), ...(outcome !== undefined ? { outcome } : {}) };
}

/** The providers a job already fell back from: routing treats each as not eligible. */
function triedProviders(job: Job): string[] {
  return [...new Set((job.routing?.fallback ?? []).filter((step) => step.outcome === "taken").map((step) => step.from))];
}

/** True when the request is routed: it has a routing member and names no provider. */
function isRouted(request: JobRequest): boolean {
  return request.routing !== undefined && typeof request.params.provider !== "string";
}

/** The job's routing decision with one more fallback step. */
function withStep(routing: RoutingDecision | undefined, step: RoutingFallbackStep): RoutingDecision | undefined {
  return routing ? { ...routing, fallback: [...(routing.fallback ?? []), step] } : undefined;
}

/**
 * The refusal of a routed job whose dispatch would run elsewhere than the
 * provider it was accepted (and reserved) for: availability or the policy
 * changed since. Retrying it decides and reserves again.
 */
function rerouted(job: Job, prepared: Extract<PreparedOperation, { ok: true }>): StructuredError | undefined {
  if (!isRouted(job.request) || prepared.provider === job.provider) return undefined;
  return routingError(
    "ROUTING_CHANGED",
    `Job ${job.id} was accepted for ${job.provider ?? "no provider"}, but routing now picks ${prepared.provider ?? "no provider"}; nothing was sent.`,
    `Retry it to decide and reserve again: vibe job retry ${job.id}`,
    { jobId: job.id, accepted: job.provider, now: prepared.provider, routing: prepared.routing },
  );
}

/** A fallback step the job did not take. */
function refusedStep(job: Job, kind: string, reason: RoutingFallbackStep["reason"], to: string | null = null, amounts: { estimateUsd?: string; remainingUsd?: string } = {}): RoutingFallbackStep {
  return { attempt: job.attempts, from: job.provider ?? "unknown", to, kind, outcome: "refused", ...(reason ? { reason } : {}), ...amounts };
}

/** The outcome of a fallback the engine tried: the job moved on, or it fails with this step recorded (and, for a budget refusal, this error). */
type FallbackResult = { moved: true } | { moved: false; step: RoutingFallbackStep; error?: JobError };

function byAge(a: Job, b: Job): number {
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;
}

// ── the improvement loop's rules ───────────────────────────────────────────

/** How an attempt's hold is closed: settled at what it cost, or released. */
type CloseBudget = Extract<TransitionBudget, { settle: unknown } | { release: true }>;

/**
 * Where an attempt's cost ended up, as its evidence records it: what the
 * budget step closing its hold settles (`accountingFor`), and nothing when
 * the step releases a hold because the attempt was not billed.
 */
function attemptCost(job: Job, cost: ReceiptCost, budget: CloseBudget): AttemptCost {
  if ("release" in budget && heldBy(job) !== undefined) {
    return { status: "confirmed", usd: formatUsd(ZERO), basis: cost.basis === "reported" || cost.basis === "metered" ? cost.basis : "none" };
  }
  const accounted = accountingFor(job, cost, budget).cost;
  const status = accounted.status === "confirmed" || accounted.status === "committed" ? accounted.status : "unknown";
  return { status, ...(status !== "unknown" && accounted.usd !== undefined ? { usd: accounted.usd } : {}), basis: accounted.basis };
}

/** Every failed check of an attempt's verdicts as `verdict:name=actual`, sorted: what stalls when it repeats. */
function failedSignature(evidence: AttemptEvidence): string[] {
  return VERDICT_ORDER.flatMap((verdict) => evidence.verdicts[verdict].checks.filter((c) => c.status === "failed").map((c) => `${verdict}:${c.name}=${c.actual}`)).sort();
}

/** The names of an attempt's failed checks, for the loop's events. */
function failedChecks(evidence: AttemptEvidence): string[] {
  return VERDICT_ORDER.flatMap((verdict) => evidence.verdicts[verdict].checks.filter((c) => c.status === "failed").map((c) => `${verdict}.${c.name}`));
}

/** True when `evidence` failed exactly as `previous` did: the same failed checks with the same measured values. */
function stalledOn(previous: AttemptEvidence | undefined, evidence: AttemptEvidence): boolean {
  if (!previous) return false;
  const now = failedSignature(evidence);
  return now.length > 0 && JSON.stringify(now) === JSON.stringify(failedSignature(previous));
}

/** `W:H` or `WxH` in a check's actual value, as numbers. */
function measuredSize(actual: string): { width: number; height: number } | undefined {
  const match = /(\d+)x(\d+)/.exec(actual);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

/**
 * A failed requirement the request itself rules out: the request states a
 * parameter explicitly (a duration, a ratio, a size, an output type) and
 * the artifact measures what the request asked, so another attempt of the
 * same request cannot meet the requirement. The message says which.
 */
function contradictedRequirement(params: Record<string, unknown>, checks: OutcomeCheck[]): string | undefined {
  const cannot = (param: string, check: OutcomeCheck) =>
    `The request asks for ${param}, and the artifact measures ${check.actual}, which the ${check.name} requirement (expected ${check.expected}) refuses: another attempt of the same request cannot meet it.`;
  for (const check of checks.filter((c) => c.status === "failed")) {
    if (check.name === "duration" && typeof params.duration === "number") {
      const measured = Number.parseFloat(check.actual);
      if (Number.isFinite(measured) && Math.abs(measured - params.duration) <= DURATION_TOLERANCE_SEC) return cannot(`duration ${params.duration}`, check);
    }
    const size = measuredSize(check.actual);
    if (check.name === "aspect_ratio" && size) {
      const asked = typeof params.ratio === "string" ? parseAspectRatio(params.ratio) : typeof params.width === "number" && typeof params.height === "number" ? { width: params.width, height: params.height } : undefined;
      if (asked && Math.abs(size.width * asked.height - size.height * asked.width) <= ASPECT_RATIO_TOLERANCE * size.height * asked.width) {
        return cannot(typeof params.ratio === "string" ? `ratio ${params.ratio}` : `${asked.width}x${asked.height}`, check);
      }
    }
    if (check.name === "resolution" && size && params.width === size.width && params.height === size.height) return cannot(`${size.width}x${size.height}`, check);
    if (check.name === "format" && typeof params.output === "string") {
      const asked = mimeForExtension(params.output);
      if (asked !== undefined && check.actual.startsWith(asked)) return cannot(`an output named ${params.output}`, check);
    }
  }
  return undefined;
}

/**
 * The refusal of a next attempt the contract's spend limit cannot cover:
 * its estimate is above what remains of `maxSpendUsd` once every ended
 * attempt's settled cost is taken off, or it has no price (or an earlier
 * attempt's cost is unknown). Amounts are decimal strings.
 */
function contractSpendRefusal(contract: OutcomeContract, estimate: CostEstimate, attempts: AttemptEvidence[]): StopDetail | undefined {
  if (contract.maxSpendUsd === undefined) return undefined;
  const limit = parseUsd(contract.maxSpendUsd);
  if (attempts.some((a) => a.cost.usd === undefined)) {
    return { message: `What an earlier attempt cost is not known, so nothing more is held against outcome.maxSpendUsd ($${contract.maxSpendUsd}); no further attempt is sent.` };
  }
  const spent = attempts.reduce((sum, a) => add(sum, parseUsd(a.cost.usd as string)), ZERO);
  const left = sub(limit, spent);
  const remainingUsd = formatUsd(compare(left, ZERO) > 0 ? left : ZERO);
  if (estimate.status !== "estimated" || estimate.usd === undefined) {
    return { message: `The next attempt has no price to hold against outcome.maxSpendUsd ($${contract.maxSpendUsd}); it is not sent.`, remainingUsd };
  }
  const estimateUsd = formatUsd(parseUsd(estimate.usd));
  if (compare(parseUsd(estimateUsd), left) <= 0) return undefined;
  return {
    message: `The next attempt is estimated at $${estimateUsd}, above the $${remainingUsd} left of outcome.maxSpendUsd ($${contract.maxSpendUsd}) after $${formatUsd(spent)} spent; it is not sent.`,
    estimateUsd,
    remainingUsd,
  };
}

/** What one attempt's end hands the improvement loop. */
interface AttemptEnd {
  /** The attempt's receipt, judged against the contract (its outcome section holds the earlier attempts' evidence too). */
  receipt: Receipt;
  /** How the attempt's hold is closed, exactly as a job without a contract closes it. */
  budget: CloseBudget;
  /** What the attempt's end records on the job besides the receipt (artifacts, cost, provider, model, take, usage). */
  patch: JobPatch;
  /** The provider may have the request and bill it without a definite answer: never sent again. */
  ambiguous: boolean;
  /** The transition reasons of the job's end, as the attempt's site names them. */
  done: string;
  failed: string;
}

class Engine implements JobEngine {
  readonly concurrency: number;
  readonly localConcurrency: number;
  readonly pollIntervalMs: number;
  private readonly store: JobStore;
  private readonly stateDir: string;
  private readonly openGenerator: (provider: string, cwd: string) => Promise<VideoGenerator>;
  private readonly now: () => Date;
  private readonly hooks: JobEngineHooks;
  private readonly log: (message: string) => void;
  private readonly onJobChange: () => void;
  private readonly allowedRoots: string[];
  private readonly runtimeId: string | undefined;
  /** Work in flight, one entry per job: a start, a poll, a collect, or a cancel. */
  private readonly tasks = new Map<string, Promise<void>>();
  /** The last non-retryable poll error recorded per job, so a repeat is not appended every tick. */
  private readonly pollErrors = new Map<string, string>();
  private stopped = false;
  private halted = false;

  constructor(options: JobEngineOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error("concurrency must be a positive integer");
    this.store = options.store;
    this.stateDir = options.stateDir;
    this.concurrency = options.concurrency;
    const localConcurrency = options.localConcurrency ?? options.concurrency;
    if (!Number.isInteger(localConcurrency) || localConcurrency < 1 || localConcurrency > options.concurrency) {
      throw new Error("localConcurrency must be a positive integer not above concurrency");
    }
    this.localConcurrency = localConcurrency;
    this.pollIntervalMs = options.pollIntervalMs;
    this.openGenerator = options.openGenerator ?? openWorkspaceVideoGenerator;
    this.now = options.now ?? (() => new Date());
    this.hooks = options.hooks ?? {};
    this.log = options.log ?? (() => undefined);
    this.onJobChange = options.onJobChange ?? (() => undefined);
    this.allowedRoots = (options.allowedRoots ?? []).map((root) => resolve(root));
    this.runtimeId = options.runtimeId;
  }

  /**
   * What a job's receipt records besides the run itself: the job, its
   * caller context, this runtime and the job's routing decision, and under
   * an outcome contract the contract with the evidence of the attempts
   * before this one.
   */
  private receiptOptions(job: Job): { jobId: string; caller?: CallerContext; runtimeId?: string; routing?: RoutingDecision; outcome?: ReceiptOutcomeOptions } {
    return {
      jobId: job.id,
      ...(job.caller !== undefined ? { caller: job.caller } : {}),
      ...(this.runtimeId !== undefined ? { runtimeId: this.runtimeId } : {}),
      ...(job.routing !== undefined ? { routing: job.routing } : {}),
      ...(job.request.outcome !== undefined ? { outcome: { contract: job.request.outcome, previous: job.outcome?.attempts ?? [] } } : {}),
    };
  }

  /** The receipt of an attempt that ended without running to an output (a refused submit, a failed provider job), under its contract. */
  private failedAttemptReceipt(job: Job, run: Outcome): Promise<Receipt> {
    const descriptor = getCapability(job.operation);
    if (!descriptor) throw new Error(`No capability for ${job.operation}`);
    const startedAt = new Date(attemptStartedAt(job));
    return buildReceipt(descriptor, job.request.params, run, startedAt, newExecutionId(this.now()), this.receiptOptions(job));
  }

  /** Tell the listener a job changed; its failure never fails the engine's work. */
  private changed(): void {
    if (this.halted) return;
    try {
      this.onJobChange();
    } catch (error) {
      this.log(`job change listener failed: ${messageOf(error)}`);
    }
  }

  /** Pass a result through, telling the listener when it changed a job. */
  private notify<T>(result: EngineResult<T>): EngineResult<T> {
    if (result.ok) this.changed();
    return result;
  }

  // ── intake ──────────────────────────────────────────────────────────────

  async submit(input: JobSubmitInput): Promise<EngineResult<{ job: Job; replay: boolean }>> {
    if (this.stopped) return { ok: false, failure: jobError("RUNTIME_ERROR", "The runtime is stopping and takes no new jobs.") };
    const params = input.params ?? {};
    const request: JobRequest = {
      operation: input.operation,
      params,
      cwd: resolve(input.cwd),
      via: input.via,
      ...(input.routing !== undefined ? { routing: input.routing } : {}),
      ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    };
    const requestHash = hashJobRequest(request);
    const key = input.idempotencyKey;
    if (key !== undefined) {
      const known = this.byKey(key, requestHash);
      if (known) return known;
    }

    // The policy is decided here, in the contract, from the policy file of this runtime's state directory.
    const prepared = await prepareOperation(requestOf(request), { cwd: request.cwd, via: request.via, stateDir: this.stateDir, allowedRoots: this.allowedRoots });
    if (!prepared.ok) return { ok: false, failure: prepared.failure };

    // A routed request names no provider: the job records the one routing chose.
    const routed = isRouted(request);
    let provider = routed ? prepared.provider : typeof params.provider === "string" ? params.provider : null;
    let model = routed ? prepared.model : typeof params.model === "string" ? params.model : null;
    let cost: ReceiptCost | null = null;
    if (prepared.mode === "async") {
      provider = prepared.plan.provider;
      model = prepared.plan.model;
      try {
        cost = await this.expectedCost(prepared);
      } catch (error) {
        return { ok: false, failure: failureFromError(error, `${request.operation} refused`) };
      }
    }

    const decision = prepared.decision;
    const run = input.workflow;
    const correlationId = input.correlationId ?? input.caller?.correlationId;
    const reserve = reservationFor(prepared.estimate, prepared.policy, run);
    const state = decision.outcome === "approval_required" ? "waiting_approval" : "queued";

    // Another submit with the same key may have landed while this one was checked.
    // From here to createJob nothing awaits, so concurrent submits reserve one at a time.
    if (key !== undefined) {
      const known = this.byKey(key, requestHash);
      if (known) return known;
    }
    let job: Job;
    try {
      job = this.store.createJob({
        request,
        provider,
        model,
        idempotencyKey: key ?? null,
        cost,
        state,
        estimate: prepared.estimate,
        policy: decision,
        ...(reserve ? { reserve } : {}),
        ...(run ? { workflow: { runId: run.runId, stepId: run.stepId } } : {}),
        ...(correlationId !== undefined ? { correlationId } : {}),
        ...(input.caller !== undefined ? { caller: input.caller } : {}),
        routing: prepared.routing,
      });
    } catch (error) {
      if (error instanceof JobStoreError && error.code === "BUDGET_EXCEEDED") return { ok: false, failure: budgetExceeded(error, request.operation) };
      throw error;
    }
    job = this.recordRouting(job, prepared.routing);
    if (prepared.policy) {
      job = this.recordDecision(job, decision, prepared.estimate);
    }
    this.schedule();
    return { ok: true, job, replay: false };
  }

  /** What an async plan is expected to cost, as the job's estimate cost; null when it has no figure. */
  private async expectedCost(prepared: Extract<PreparedOperation, { ok: true }>): Promise<ReceiptCost | null> {
    if (prepared.mode !== "async") return null;
    const usd = await prepared.plan.expectedCostUsd();
    return usd === undefined ? null : { usd, currency: "USD", basis: "estimate", verified: false };
  }

  /**
   * Put the routing decision of a request with a routing member on the
   * job's event log. A request without one runs where it always did; its
   * decision is on the job and its receipt, and its events are as before.
   */
  private recordRouting(job: Job, routing: RoutingDecision): Job {
    if (job.request.routing === undefined) return job;
    this.store.appendEvent(job.id, "routing_decided", {
      policy: routing.policy,
      winner: routing.winner,
      rule: routing.rule,
      candidates: routing.candidates.map((candidate) => ({ provider: candidate.provider, eligible: candidate.eligible, reason: candidate.reason.code })),
    });
    return this.store.getJob(job.id) ?? job;
  }

  /** Put the policy's decision on the job's event log. */
  private recordDecision(job: Job, decision: PolicyDecision, estimate: CostEstimate): Job {
    this.store.appendEvent(job.id, "policy_decided", {
      outcome: decision.outcome,
      rules: decision.rules,
      estimate: { ...estimate },
      ...(job.state === "waiting_approval" ? { waiting: "approval" } : {}),
    });
    return this.store.getJob(job.id) ?? job;
  }

  private byKey(key: string, requestHash: string): EngineResult<{ job: Job; replay: boolean }> | undefined {
    const existing = this.store.findByIdempotencyKey(key);
    if (!existing) return undefined;
    if (existing.requestHash === requestHash) return { ok: true, job: existing, replay: true };
    return {
      ok: false,
      failure: jobError(
        "IDEMPOTENCY_CONFLICT",
        `Idempotency key "${key}" already names job ${existing.id}, which was submitted with a different request.`,
        "Use a new key for a different request, or resend the original request to get the same job back.",
        { jobId: existing.id },
      ),
    };
  }

  // ── scheduling ──────────────────────────────────────────────────────────

  schedule(): void {
    if (this.stopped) return;
    const counts = this.store.countsByState();
    let active = ACTIVE_STATES.reduce((sum, state) => sum + counts[state], 0);
    // The local limit binds only when it is below the overall one.
    const bounded = this.localConcurrency < this.concurrency;
    let activeLocal = bounded ? this.store.listJobs({ state: [...ACTIVE_STATES] }).filter((job) => this.runsLocally(job)).length : 0;
    const queued = this.store.listJobs({ state: "queued" }).filter((job) => !this.tasks.has(job.id)).sort(byAge);
    for (const job of queued) {
      if (active >= this.concurrency) break;
      const local = bounded && this.runsLocally(job);
      // A local job over the local limit stays queued; a later remote job may still take a free slot.
      if (local && activeLocal >= this.localConcurrency) continue;
      // The provider's mode where it has its own: the mock video provider runs sync, in this process.
      const mode = executionModeOf(job.operation, job.request.params);
      this.launch(job.id, () => (mode === "async" ? this.submitExternal(job) : this.runSync(job)));
      active += 1;
      if (local) activeLocal += 1;
    }
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    this.enforceDuration();
    this.schedule();
    for (const job of this.store.listJobs({ state: POLLED_STATES })) {
      if (this.tasks.has(job.id)) continue;
      this.launch(job.id, () => this.poll(job.id));
    }
  }

  /**
   * End jobs whose current attempt has run past the policy's maximum
   * duration, measured with the engine's clock from when the attempt left
   * the queue. Queued and waiting_approval jobs are not timed, and a job
   * already being cancelled, submitted or collected is left to finish. A
   * waiting external job is cancelled at the provider where it can be (its
   * reservation is released only once a poll confirms the cancel);
   * otherwise it fails with its reservation committed at the estimate,
   * since the provider may still bill it. A running job likewise fails with
   * its reservation committed.
   */
  private enforceDuration(): void {
    const loaded = loadPolicy(this.stateDir);
    if (!loaded.ok) {
      this.log(`max duration not enforced: ${loaded.failure.error}`);
      return;
    }
    const seconds = loaded.policy?.maxDurationSeconds;
    if (seconds === undefined) return;
    const now = this.now().getTime();
    for (const job of this.store.listJobs({ state: ["running", "waiting_external"] })) {
      if (now - attemptStartedAt(job) <= seconds * 1000) continue;
      if (job.state === "running") {
        const error = maxDurationError(job.id, seconds, "it was ended, and its reservation is committed because a paid call may still bill.");
        this.store.transition(job.id, "failed", { error }, "max_duration: the job ran too long", this.ranLocally(job) ? { release: true } : commitHeld(job));
        this.store.appendEvent(job.id, "policy_enforced", { rule: "max_duration", maxDurationSeconds: seconds });
      } else if (!this.tasks.has(job.id)) {
        void this.launch(job.id, () => this.expireExternal(job, seconds));
      }
    }
  }

  /** Cancel a waiting external job that ran too long, or fail it with its reservation committed when it cannot be cancelled. */
  private async expireExternal(job: Job, seconds: number): Promise<void> {
    const handle = job.external?.handle;
    let cancelProblem = "the job has no stored provider handle";
    if (handle) {
      try {
        const generator = await this.openGenerator(handle.provider, job.request.cwd);
        this.check();
        if (generator.cancelVideoJob) {
          await generator.cancelVideoJob(handle);
          this.check();
          const current = this.require(job.id);
          if (current.state === "waiting_external") {
            const error = maxDurationError(job.id, seconds, "the provider accepted a cancel, and its reservation is released once a poll confirms it.");
            this.store.transition(job.id, "cancel_requested", { error, cancelError: null }, "max_duration: the provider accepted the cancel");
            this.store.appendEvent(job.id, "policy_enforced", { rule: "max_duration", maxDurationSeconds: seconds, action: "cancel_requested" });
          }
          return;
        }
        cancelProblem = `${handle.provider} has no cancel API`;
      } catch (error) {
        if (error instanceof Halted) throw error;
        this.check();
        cancelProblem = messageOf(error);
      }
    }
    const current = this.require(job.id);
    if (current.state !== "waiting_external") return;
    const error = maxDurationError(
      job.id,
      seconds,
      `it was not cancelled at the provider (${cancelProblem}), so it may still bill: its reservation is committed at the estimate.`,
    );
    this.store.transition(job.id, "failed", { error }, "max_duration: the job ran too long", commitHeld(current));
    this.store.appendEvent(job.id, "policy_enforced", { rule: "max_duration", maxDurationSeconds: seconds, action: "failed" });
  }

  async idle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks.values()]);
  }

  async drain(): Promise<void> {
    this.stopped = true;
    await this.idle();
  }

  halt(): void {
    this.stopped = true;
    this.halted = true;
  }

  /**
   * Run `work` as the job's one task. Its first step (the transition out
   * of queued, for a start) runs before this returns, so the next schedule
   * already counts the slot.
   */
  private launch(jobId: string, work: () => Promise<unknown>): Promise<void> {
    const task = (async () => {
      try {
        await work();
      } catch (error) {
        this.onTaskError(jobId, error);
      }
    })().finally(() => {
      this.tasks.delete(jobId);
      this.schedule();
      this.changed();
    });
    this.tasks.set(jobId, task);
    return task;
  }

  private onTaskError(jobId: string, error: unknown): void {
    if (this.halted || error instanceof Halted) return;
    this.log(`job ${jobId}: ${messageOf(error)}`);
    try {
      const job = this.store.getJob(jobId);
      if (job?.state === "running") {
        // A paid call may have been made before the failure: its hold is committed, not released.
        this.store.transition(
          jobId,
          "failed",
          { error: { code: "RUNTIME_ERROR", message: messageOf(error) } },
          "the runtime failed while running the job",
          this.ranLocally(job) ? { release: true } : (commitHeld(job) ?? { release: true }),
        );
      } else if (job?.state === "submitting") {
        this.store.transition(jobId, "unknown_external_state", { error: mayHaveBilled(jobId, job.provider, messageOf(error)) }, "the submit failed in the runtime");
      }
      // Waiting and collecting jobs keep their state: the next tick polls them again.
    } catch (inner) {
      this.log(`job ${jobId}: could not record the failure: ${messageOf(inner)}`);
    }
  }

  private check(): void {
    if (this.halted) throw new Halted();
  }

  private require(jobId: string): Job {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error(`No job ${jobId}`);
    return job;
  }

  // ── sync operations ─────────────────────────────────────────────────────

  private async runSync(queued: Job): Promise<void> {
    const id = queued.id;
    const job = this.store.transition(id, "running", {}, "started");
    await this.hooks.beforeRun?.(job);
    this.check();
    const { operation } = job.request;
    // Decided again at dispatch: a policy changed since submit refuses here, before any provider request.
    const prepared = await this.prepareAttempt(job, job.attempts, triedProviders(job));
    this.check();
    const refused = prepared.ok ? (unapproved(job, prepared.decision, operation) ?? rerouted(job, prepared)) : prepared.failure;
    if (refused) {
      this.store.transition(
        id,
        "failed",
        { error: jobErrorOf(refused), ...this.loopEnded(job, "not_retryable", { message: refused.error }) },
        "the request was refused when the job started",
        { release: true },
      );
      return;
    }
    if (!prepared.ok) return;
    if (prepared.mode !== "sync") {
      this.store.transition(
        id,
        "failed",
        { error: { code: "EXECUTION_FAILED", message: `${operation} is not a sync operation.` } },
        "wrong execution mode",
        { release: true },
      );
      return;
    }
    const startedAt = this.now();
    let outcome: Outcome;
    try {
      // A later attempt under an outcome contract may replace the output an earlier one delivered.
      outcome = await this.replacing(this.replaceableOutput(job), () => prepared.run());
    } catch (error) {
      this.check();
      // A missing key is refused before anything is sent; any other failure may have followed a paid call.
      const current = this.require(id);
      const budget = error instanceof ApiKeyError ? { release: true as const } : settleUnfinished(current, undefined, !this.ranLocally(current));
      const failure = failureFromError(error, `${operation} failed`);
      if (current.request.outcome && current.state === "running") {
        const run: Outcome = { provider: prepared.provider, model: prepared.model, inputs: [], outputs: [], cost: NO_CHARGE, error: jobErrorOf(failure) };
        const receipt = await buildReceipt(prepared.descriptor, prepared.params, run, startedAt, newExecutionId(startedAt), this.receiptOptions(current));
        this.check();
        const ambiguous = !this.ranLocally(current) && !(error instanceof ApiKeyError) && AMBIGUOUS_KINDS.has(failure.errorKind ?? "");
        await this.afterAttempt(current, { receipt, budget, patch: {}, ambiguous, done: "the operation completed", failed: "the operation failed" });
        return;
      }
      this.store.transition(id, "failed", { error: jobErrorOf(failure) }, "the operation failed", budget);
      return;
    }
    this.check();
    let receipt = await buildReceipt(prepared.descriptor, prepared.params, outcome, startedAt, newExecutionId(startedAt), this.receiptOptions(job));
    this.check();
    const current = this.require(id);
    if (current.state !== "running") {
      // Ended while it ran (max_duration): it stays ended, but its record says what the run still produced.
      this.store.patchJob(
        id,
        {
          artifacts: receipt.outputs.map((o) => ({ hash: o.hash, bytes: o.bytes, mimeType: o.mimeType, path: o.path })),
          ...(receipt.takeId ? { takeId: receipt.takeId } : {}),
        },
        { type: "late_result", data: { status: receipt.status, state: current.state, outputs: receipt.outputs.map((o) => o.path), cost: receipt.cost } },
      );
      const extra = lateCharge(current, receipt.cost);
      if (extra !== undefined) this.store.recordCharge(id, extra, { late: true });
      return;
    }
    // An output that failed validation was still produced (and billed); a provider error of an ambiguous kind may have been billed.
    const mayHaveBeenBilled = !this.ranLocally(current) && (!outcome.error || AMBIGUOUS_KINDS.has(outcome.error.kind ?? ""));
    if (current.request.outcome) {
      // Under an outcome contract the loop decides what follows, routing fallback included.
      await this.afterAttempt(current, {
        receipt,
        budget: receipt.status === "completed" ? settleFinished(current, receipt.cost) : settleUnfinished(current, receipt.cost, mayHaveBeenBilled),
        patch: {
          artifacts: receipt.outputs.map((o) => ({ hash: o.hash, bytes: o.bytes, mimeType: o.mimeType, path: o.path })),
          cost: receipt.cost,
          provider: receipt.provider,
          model: receipt.model,
          ...(receipt.takeId ? { takeId: receipt.takeId } : {}),
        },
        ambiguous: !this.ranLocally(current) && AMBIGUOUS_KINDS.has(outcome.error?.kind ?? ""),
        done: "the operation completed",
        failed: "the operation failed",
      });
      return;
    }
    let fallbackError: JobError | undefined;
    if (receipt.status !== "completed" && outcome.error?.kind !== undefined && this.fallsBack(current, outcome.error.kind)) {
      // A reported charge is spend: the attempt was billed, so the job does not move to another provider on its own.
      const charged = reportedCharge(receipt.cost);
      const billed = charged !== undefined && compare(parseUsd(charged), ZERO) > 0;
      const fell: FallbackResult = billed
        ? { moved: false, step: refusedStep(current, outcome.error.kind, "outcome_unknown") }
        : await this.fallBack(current, outcome.error.kind, outcome.error.message);
      this.check();
      if (fell.moved) return;
      const routing = withStep(current.routing, fell.step);
      if (routing) receipt = { ...receipt, routing };
      fallbackError = fell.error;
    }
    const budget = receipt.status === "completed" ? settleFinished(current, receipt.cost) : settleUnfinished(current, receipt.cost, mayHaveBeenBilled);
    receipt = withAccounting(receipt, accountingFor(current, receipt.cost, budget));
    const artifacts: JobArtifact[] = receipt.outputs.map((o) => ({ hash: o.hash, bytes: o.bytes, mimeType: o.mimeType, path: o.path }));
    const patch: JobPatch = {
      receipt,
      artifacts,
      cost: receipt.cost,
      provider: receipt.provider,
      model: receipt.model,
      ...(receipt.takeId ? { takeId: receipt.takeId } : {}),
      ...(receipt.routing !== undefined ? { routing: receipt.routing } : {}),
    };
    if (receipt.status === "completed") {
      this.store.transition(id, "completed", patch, "the operation completed", budget);
    } else {
      this.store.transition(
        id,
        "failed",
        { ...patch, error: fallbackError ?? receipt.error ?? { code: "EXECUTION_FAILED", message: `${operation} failed` } },
        "the operation failed",
        budget,
      );
    }
  }

  /**
   * The contract's checks of a job's attempt `attempts`, with the providers
   * routing must not pick again. Under an outcome contract, the output an
   * earlier attempt delivered (`artifacts`, the job's by default) may be
   * replaced while it still holds those bytes.
   */
  private prepareAttempt(job: Job, attempts: number, excludeProviders: string[], artifacts: JobArtifact[] = job.artifacts): Promise<PreparedOperation> {
    const { cwd, via } = job.request;
    const replaceOutput = this.replaceableOutput(job, artifacts);
    return prepareOperation(requestOf(job.request), {
      cwd,
      via,
      stateDir: this.stateDir,
      allowedRoots: this.allowedRoots,
      attempts,
      ...(excludeProviders.length > 0 ? { excludeProviders } : {}),
      ...(replaceOutput ? { replaceOutput } : {}),
    });
  }

  /**
   * The output a later attempt under an outcome contract may replace: the
   * request's output, when one of `artifacts` (an earlier attempt's) was
   * delivered there, with the hash recorded for it.
   */
  private replaceableOutput(job: Job, artifacts: JobArtifact[] = job.artifacts): { path: string; sha256: string } | undefined {
    if (job.request.outcome === undefined || typeof job.request.params.output !== "string") return undefined;
    const output = resolve(job.request.cwd, job.request.params.output);
    const delivered = artifacts.find((artifact) => resolve(artifact.path) === output);
    return delivered ? { path: output, sha256: delivered.hash.value } : undefined;
  }

  /**
   * Run a sync attempt that may replace the file an earlier attempt
   * delivered: the file is set aside while it still holds the recorded
   * bytes, and put back when the attempt wrote nothing there (it is kept in
   * the artifact store either way).
   */
  private async replacing<T>(replace: { path: string; sha256: string } | undefined, run: () => Promise<T>): Promise<T> {
    if (!replace) return run();
    let aside: string | undefined;
    try {
      if ((await lstat(replace.path)).isFile() && (await hashFile(replace.path)).sha256 === replace.sha256) {
        aside = join(dirname(replace.path), `.${basename(replace.path)}.previous-${randomBytes(4).toString("hex")}`);
        await rename(replace.path, aside);
      }
    } catch {
      // Nothing there to set aside: the attempt writes a new file.
    }
    try {
      return await run();
    } finally {
      if (aside !== undefined) {
        if (occupied(replace.path)) await rm(aside, { force: true });
        else await rename(aside, replace.path);
      }
    }
  }

  /**
   * Whether a failed attempt is one a routing fallback considers: a routed
   * request (a routing member, no provider named) on a provider, failing
   * with a kind the provider error taxonomy marks retryable. An ambiguous
   * kind is considered only to record why the job does not move.
   */
  private fallsBack(job: Job, kind: string): boolean {
    return isRouted(job.request) && job.provider !== null && retryableKind(kind);
  }

  /**
   * After a routed attempt failed retryably: move the job to the next
   * eligible candidate, or say why it does not. An ambiguous kind (the
   * provider may have run and billed it) never moves the job off a remote
   * provider; a run on this machine cannot have billed, so it can. Otherwise the
   * contract decides again with the tried providers excluded and the next
   * attempt's number; with a candidate, one commit takes the fallback edge
   * (to waiting_approval when the policy holds the candidate for approval),
   * releases the failed attempt's hold and reserves the candidate's
   * estimate. A reservation that does not fit leaves the job and its hold
   * as they were, and the job fails with BUDGET_EXCEEDED: nothing reaches
   * the candidate.
   */
  private async fallBack(job: Job, kind: string, message: string, outcome?: JobOutcomeState): Promise<FallbackResult> {
    // A run on this machine (the local endpoint, a mock) bills nothing, so an ambiguous failure there is safe to move on from.
    if (AMBIGUOUS_KINDS.has(kind) && !this.ranLocally(job)) return { moved: false, step: refusedStep(job, kind, "outcome_unknown") };
    const from = job.provider ?? "unknown";
    const tried = [...new Set([...triedProviders(job), from])];
    const { operation } = job.request;
    const prepared = await this.prepareAttempt(job, job.attempts + 1, tried);
    this.check();
    if (!prepared.ok || prepared.provider === null) return { moved: false, step: refusedStep(job, kind, "no_candidate") };
    const to = prepared.provider;
    const estimateUsd = prepared.estimate.status === "estimated" ? prepared.estimate.usd : undefined;
    let cost: ReceiptCost | null;
    try {
      cost = await this.expectedCost(prepared);
    } catch {
      return { moved: false, step: refusedStep(job, kind, "no_candidate", to, estimateUsd !== undefined ? { estimateUsd } : {}) };
    }
    this.check();
    const current = this.require(job.id);
    if (current.state !== job.state) return { moved: false, step: refusedStep(job, kind, "no_candidate") };

    const reserve = reservationFor(prepared.estimate, prepared.policy, this.runBudgetOf(current));
    const budget: TransitionBudget = reserve ? { releaseAndReserve: reserve } : { release: true };
    const step: RoutingFallbackStep = { attempt: current.attempts, from, to, kind, outcome: "taken", ...(estimateUsd !== undefined ? { estimateUsd } : {}) };
    const routing: RoutingDecision = { ...prepared.routing, fallback: [...(current.routing?.fallback ?? []), step] };
    const target = prepared.decision.outcome === "approval_required" ? "waiting_approval" : "queued";
    let moved: Job;
    try {
      moved = this.store.transition(
        job.id,
        target,
        {
          error: null,
          cancelError: null,
          external: null,
          takeId: null,
          receipt: null,
          artifacts: [],
          usage: null,
          cost,
          estimate: prepared.estimate,
          policy: prepared.decision,
          provider: to,
          model: prepared.model,
          routing,
          ...(outcome ? { outcome } : {}),
        },
        "fallback",
        budget,
      );
    } catch (error) {
      if (!(error instanceof JobStoreError) || error.code !== "BUDGET_EXCEEDED") throw error;
      const refusal = budgetExceeded(error, operation);
      const remainingUsd = String(error.data?.remaining);
      const where = refusal.data?.scope === "workflow" ? `the remaining budget of workflow run ${String(error.data?.runId)}` : "the remaining budget";
      return {
        moved: false,
        step: refusedStep(current, kind, "budget", to, { ...(estimateUsd !== undefined ? { estimateUsd } : {}), remainingUsd }),
        error: {
          code: "BUDGET_EXCEEDED",
          message:
            `${operation} failed on ${from} (${kind}), and the next candidate ${to}${prepared.model ? ` (${prepared.model})` : ""} was not tried: ` +
            `its estimate of $${String(error.data?.estimate)} does not fit in ${where} of $${remainingUsd} (limit $${String(error.data?.limit)}). Nothing was sent to ${to}.`,
          data: { ...refusal.data, candidate: { provider: to, model: prepared.model }, failed: { provider: from, kind, message } },
        },
      };
    }
    this.store.appendEvent(job.id, "routing_fallback", { ...step, model: prepared.model, message, waiting: moved.state === "waiting_approval" ? "approval" : null });
    if (prepared.policy) this.recordDecision(this.require(job.id), prepared.decision, prepared.estimate);
    return { moved: true };
  }

  // ── the improvement loop ────────────────────────────────────────────────

  /**
   * Decide what follows an attempt of a job under an outcome contract, the
   * loop's one decision point. The attempt's evidence (its verdicts, what
   * it wrote, and what it cost as its hold is settled) is appended, then in
   * order: the outcome is met; the attempt limit is reached; a routed job
   * falls back on a provider error (M7's rule keeps precedence); the
   * failure is not retryable; the attempt failed as the one before it
   * (stalled); the next attempt's estimate does not fit what remains of
   * the contract's spend limit. Any of these ends the job (stopLoop).
   * Otherwise the same request is checked and priced again, the artifacts
   * so far are kept in the artifact store, and one commit settles this
   * attempt's hold, reserves the next attempt's estimate (refused by the
   * shared or the workflow run's budget, which ends the job) and moves the
   * job to queued or waiting_approval with reason `improve`. Nothing is
   * sent here: the scheduler dispatches the next attempt from the store,
   * so a restart neither loses the evidence nor sends it twice.
   */
  private async afterAttempt(current: Job, end: AttemptEnd): Promise<void> {
    const id = current.id;
    const contract = current.request.outcome as OutcomeContract;
    const section = end.receipt.outcome;
    if (!section) throw new Error(`The receipt of job ${id} has no outcome section`);
    const judged = section.attempts.at(-1) as AttemptEvidence;
    const evidence: AttemptEvidence = { ...judged, attempt: current.attempts, cost: attemptCost(current, end.receipt.cost, end.budget) };
    const previous = current.outcome?.attempts ?? [];
    const attempts = [...previous, evidence];
    let receipt: Receipt = { ...withAccounting(end.receipt, accountingFor(current, end.receipt.cost, end.budget)), outcome: { ...section, attempts } };
    this.store.appendEvent(id, "outcome_evaluated", {
      attempt: current.attempts,
      status: receipt.status,
      verdicts: Object.fromEntries(VERDICT_ORDER.map((name) => [name, evidence.verdicts[name].status])),
      semantic: evidence.semantic.status,
      failed: failedChecks(evidence),
    });
    const stop = (reason: StopReason, detail?: StopDetail, error?: JobError) => this.stopLoop(current, end, receipt, attempts, reason, detail, error);

    if (receipt.status === "completed") return stop("outcome_met");
    const limit = Math.min(attemptLimit(contract), MAX_STEP_ATTEMPTS);
    if (current.attempts >= limit) return stop("attempts_exhausted", { message: `The contract allows ${limit} attempt(s), and all were made.` });
    const denied = this.attemptsDenied(current);
    if (denied) return stop("attempts_exhausted", { message: denied.error });
    if (current.history.some((entry) => entry.attempt === current.attempts && entry.to === "cancel_requested")) {
      return stop("not_retryable", { message: "A cancel was requested during this attempt, so no further attempt is sent." });
    }

    const kind = receipt.error?.kind;
    if (kind !== undefined && this.fallsBack(current, kind)) {
      // A reported charge is spend, and an ambiguous kind may have been billed: the job does not move on its own.
      const charged = reportedCharge(receipt.cost);
      const billed = (charged !== undefined && compare(parseUsd(charged), ZERO) > 0) || end.ambiguous;
      const pending = { attempt: current.attempts + 1 };
      const fell: FallbackResult = billed
        ? { moved: false, step: refusedStep(current, kind, "outcome_unknown") }
        : await this.fallBack(current, kind, receipt.error?.message ?? "", { attempts, pending, receipt });
      this.check();
      if (fell.moved) return;
      const routing = withStep(current.routing, fell.step);
      if (routing) receipt = { ...receipt, routing };
      if (fell.error) {
        const data = fell.error.data ?? {};
        return stop(
          "budget_exhausted",
          { message: fell.error.message, ...(typeof data.estimateUsd === "string" ? { estimateUsd: data.estimateUsd } : {}), ...(typeof data.remainingUsd === "string" ? { remainingUsd: data.remainingUsd } : {}) },
          fell.error,
        );
      }
    }
    const unretryable = this.notRetryable(current, receipt, end.ambiguous);
    if (unretryable) return stop("not_retryable", unretryable);
    if (stalledOn(previous.at(-1), evidence)) {
      return stop("stalled", { message: `Attempt ${current.attempts} failed the same checks with the same measurements as attempt ${previous.at(-1)?.attempt}: ${failedChecks(evidence).join(", ")}.` });
    }

    // The same request, checked and priced again for the next attempt; it may replace the output this one delivered.
    const artifacts = end.patch.artifacts && end.patch.artifacts.length > 0 ? end.patch.artifacts : current.artifacts;
    const prepared = await this.prepareAttempt(current, current.attempts + 1, triedProviders(current), artifacts);
    this.check();
    if (!prepared.ok) return stop("not_retryable", { message: prepared.failure.error, ...(prepared.failure.errorKind ? { kind: prepared.failure.errorKind } : {}) });
    let cost: ReceiptCost | null;
    try {
      cost = await this.expectedCost(prepared);
    } catch (error) {
      return stop("not_retryable", { message: messageOf(error), ...(isProviderError(error) ? { kind: error.kind } : {}) });
    }
    this.check();
    const overSpend = contractSpendRefusal(contract, prepared.estimate, attempts);
    if (overSpend) return stop("budget_exhausted", overSpend);

    await this.keepArtifacts(receipt.outputs);
    this.check();
    const fresh = this.require(id);
    if (fresh.state !== current.state) return;
    const reserve = reservationFor(prepared.estimate, prepared.policy, this.runBudgetOf(fresh));
    const budget: TransitionBudget = reserve ? { closeAndReserve: { close: end.budget, reserve } } : end.budget;
    const target = prepared.decision.outcome === "approval_required" ? "waiting_approval" : "queued";
    const estimateUsd = prepared.estimate.status === "estimated" ? prepared.estimate.usd : undefined;
    const fallback = (receipt.routing ?? current.routing)?.fallback;
    const pending = { attempt: current.attempts + 1, ...(estimateUsd !== undefined ? { estimateUsd } : {}), ...(target === "waiting_approval" ? { waiting: "approval" as const } : {}) };
    try {
      this.store.transition(
        id,
        target,
        {
          artifacts,
          error: null,
          cancelError: null,
          external: null,
          takeId: null,
          receipt: null,
          usage: null,
          cost,
          estimate: prepared.estimate,
          policy: prepared.decision,
          routing: { ...prepared.routing, ...(fallback ? { fallback } : {}) },
          ...(isRouted(fresh.request) ? { provider: prepared.provider, model: prepared.model } : {}),
          outcome: { attempts, pending, receipt },
        },
        "improve",
        budget,
      );
    } catch (error) {
      if (!(error instanceof JobStoreError) || error.code !== "BUDGET_EXCEEDED") throw error;
      const refusal = budgetExceeded(error, current.operation);
      return stop(
        "budget_exhausted",
        { message: refusal.error, estimateUsd: String(error.data?.estimate), remainingUsd: String(error.data?.remaining) },
        { ...jobErrorOf(refusal), ...(refusal.data ? { data: refusal.data } : {}) },
      );
    }
    this.store.appendEvent(id, "improvement_attempt", { attempt: pending.attempt, after: current.attempts, failed: failedChecks(evidence), ...(estimateUsd !== undefined ? { estimateUsd } : {}), waiting: pending.waiting ?? null });
    if (prepared.policy) this.recordDecision(this.require(id), prepared.decision, prepared.estimate);
  }

  /**
   * Why the failure of an attempt is not worth another attempt of the same
   * request, or undefined when it may be: a provider error kind the
   * taxonomy marks not retryable (`retryableKind`), an ambiguous one (the
   * provider may have billed it), any other failure of the run (a policy
   * refusal, a local step) except a result the provider reported failed,
   * and a missed requirement the request's own parameter rules out. An
   * output that is not whole, fails technical validation or misses a
   * requirement is retryable.
   */
  private notRetryable(job: Job, receipt: Receipt, ambiguous: boolean): StopDetail | undefined {
    if (receipt.status === "partial") {
      const contradicted = contradictedRequirement(job.request.params, receipt.outcome?.verdicts.compliance.checks ?? []);
      return contradicted ? { message: contradicted } : undefined;
    }
    const error = receipt.error;
    if (!error) return undefined;
    if (error.kind !== undefined) {
      if (ambiguous) return { kind: error.kind, message: `The attempt failed with ${error.kind} after the request may have reached the provider, which may bill it; it is not sent again. ${error.message}` };
      return retryableKind(error.kind) ? undefined : { kind: error.kind, message: `The provider error kind ${error.kind} is not retryable: ${error.message}` };
    }
    if (IMPROVABLE_CODES.has(error.code)) return undefined;
    return { message: `${error.code} is not retryable: ${error.message}` };
  }

  /**
   * End an improvement loop with the attempt that just ended: `completed`
   * only when its receipt is, otherwise `failed` with `error` (a budget
   * refusal) or the receipt's own error (OUTCOME_UNMET for a partial one,
   * else the execution error). The receipt records every attempt's
   * evidence and the stop reason; the attempt's hold closes in the same
   * commit, exactly as a job without a contract closes it.
   */
  private stopLoop(current: Job, end: AttemptEnd, receipt: Receipt, attempts: AttemptEvidence[], reason: StopReason, detail?: StopDetail, error?: JobError): void {
    const id = current.id;
    const fresh = this.require(id);
    if (fresh.state !== current.state) {
      // Ended while the loop decided (max_duration): it stays ended.
      this.log(`job ${id}: the outcome loop stopped (${reason}) after the job became ${fresh.state}`);
      return;
    }
    const final: Receipt = { ...receipt, outcome: { ...(receipt.outcome as NonNullable<Receipt["outcome"]>), attempts, stopReason: reason, ...(detail ? { stopDetail: detail } : {}) } };
    const patch: JobPatch = {
      ...end.patch,
      receipt: final,
      outcome: { attempts, stopReason: reason, ...(detail ? { stopDetail: detail } : {}) },
      ...(final.routing !== undefined ? { routing: final.routing } : {}),
    };
    if (final.status === "completed") {
      this.store.transition(id, "completed", patch, end.done, end.budget);
    } else {
      const failure = error ?? final.error ?? { code: OUTCOME_UNMET, message: "The output does not meet the outcome contract." };
      this.store.transition(id, "failed", { ...patch, error: failure }, end.failed, end.budget);
    }
    this.store.appendEvent(id, "improvement_stopped", { stopReason: reason, attempts: attempts.length, ...(detail ? { ...detail } : {}) });
  }

  /**
   * What ending a loop that waits on its next attempt (the loop's own, or
   * one a user retry queued) records: the last attempt's receipt with the
   * stop reason, and the evidence so far. Empty for a job with no attempt
   * evidence.
   */
  private loopEnded(job: Job, reason: StopReason, detail: StopDetail): JobPatch {
    const state = job.outcome;
    if (!state || (!state.pending && state.attempts.length === 0)) return {};
    const outcome = { attempts: state.attempts, stopReason: reason, stopDetail: detail };
    const last = state.receipt;
    if (!last?.outcome) return { outcome };
    return { outcome, receipt: { ...last, outcome: { ...last.outcome, attempts: state.attempts, stopReason: reason, stopDetail: detail } } };
  }

  /**
   * Keep an attempt's outputs in the artifact store before the next attempt
   * may replace the file they were delivered to. A downloaded one is there
   * already; a file that no longer holds its bytes is left out.
   */
  private async keepArtifacts(outputs: Array<Pick<Artifact, "path" | "hash" | "bytes" | "mimeType">>): Promise<void> {
    for (const output of outputs) {
      if (existsSync(artifactPath(this.stateDir, output.hash.value)) || !existsSync(output.path)) continue;
      try {
        await putArtifact(this.stateDir, createReadStream(output.path), { declaredSha256: output.hash.value, declaredBytes: output.bytes, mimeType: output.mimeType });
      } catch (error) {
        if (!(error instanceof ArtifactIntegrityError)) throw error;
        this.log(`${output.path} changed since its attempt wrote it; it is not kept in the artifact store: ${error.message}`);
      }
    }
  }

  // ── async operations: submit ────────────────────────────────────────────

  private async submitExternal(queued: Job): Promise<void> {
    const id = queued.id;
    // Persisted before the provider is called: a crash from here on is an unknown submit, never a resubmit.
    const job = this.store.transition(id, "submitting", {}, "submitting to the provider");
    const { operation, cwd, via } = job.request;
    // Decided again at dispatch: a policy changed since submit refuses here, before any provider request.
    const prepared = await this.prepareAttempt(job, job.attempts, triedProviders(job));
    this.check();
    const refused = prepared.ok ? (unapproved(job, prepared.decision, operation) ?? rerouted(job, prepared)) : prepared.failure;
    if (refused) {
      this.store.transition(
        id,
        "failed",
        { error: jobErrorOf(refused), ...this.loopEnded(job, "not_retryable", { message: refused.error }) },
        "the request was refused when the job started",
        { release: true },
      );
      return;
    }
    if (!prepared.ok) return;
    if (prepared.mode !== "async") {
      this.store.transition(
        id,
        "failed",
        { error: { code: "EXECUTION_FAILED", message: `${operation} is not an async operation.` } },
        "wrong execution mode",
        { release: true },
      );
      return;
    }
    const plan = prepared.plan;

    let accepted: VideoJob | undefined;
    let result: VideoGenerateResult | undefined;
    let thrown: unknown;
    try {
      result = await withSingleAttempt(() =>
        executeVideoGenerate({
          ...plan.options,
          wait: false,
          take: plan.options.take ?? { via, command: takeCommandFor(via, "job submit", "job_submit"), cwd },
          onSubmitted: async (handle) => {
            accepted = handle;
            await this.hooks.onAccepted?.(this.require(id), handle);
            this.check();
            this.store.transition(
              id,
              "waiting_external",
              { external: { provider: handle.provider, id: handle.id, handle } },
              "the provider accepted the job",
            );
          },
        }),
      );
    } catch (error) {
      thrown = error;
    }
    this.check();

    const current = this.require(id);
    if (current.state === "waiting_external") {
      if (result?.takeId) this.store.patchJob(id, { takeId: result.takeId }, { type: "take_recorded", data: { takeId: result.takeId } });
      return;
    }
    if (current.state !== "submitting") return;

    const detail = thrown !== undefined ? messageOf(thrown) : (result?.error ?? "the submit failed");
    const unknownCost: ReceiptCost = { usd: current.cost?.usd ?? 0, currency: "USD", basis: "estimate", verified: false };
    if (accepted) {
      // The provider has the job but its handle was not stored: keep it for the record.
      this.store.transition(
        id,
        "unknown_external_state",
        {
          error: mayHaveBilled(id, accepted.provider, `the job id ${accepted.id} could not be stored: ${detail}`),
          external: { provider: accepted.provider, id: accepted.id, handle: accepted },
          cost: unknownCost,
        },
        "the provider accepted the job but its handle was not stored",
      );
      return;
    }
    if (thrown instanceof ApiKeyError) {
      this.store.transition(id, "failed", { error: jobErrorOf(thrown.toStructured()) }, "no API key; nothing was sent", { release: true });
      return;
    }
    const kind = result?.errorKind;
    if (thrown !== undefined || kind === undefined || AMBIGUOUS_KINDS.has(kind)) {
      // The provider may have the request: a routed job records that it did not move to another candidate.
      const routing = kind !== undefined && this.fallsBack(current, kind) ? withStep(current.routing, refusedStep(current, kind, "outcome_unknown")) : undefined;
      this.store.transition(
        id,
        "unknown_external_state",
        { error: { ...mayHaveBilled(id, plan.provider, detail), ...(kind ? { kind } : {}) }, cost: unknownCost, ...(routing ? { routing } : {}) },
        "the submit's outcome is unknown",
      );
      return;
    }
    if (current.request.outcome) {
      // The provider refused the request: nothing was billed, and the loop decides what follows.
      const error: JobError = { code: providerFailure(detail, kind).code, message: detail, kind };
      const receipt = await this.failedAttemptReceipt(current, { provider: plan.provider, model: plan.model, inputs: [], outputs: [], cost: NO_CHARGE, error });
      this.check();
      await this.afterAttempt(current, { receipt, budget: { release: true }, patch: { cost: NO_CHARGE }, ambiguous: false, done: "the provider refused the request", failed: "the provider refused the request" });
      return;
    }
    let routing: RoutingDecision | undefined;
    let fallbackError: JobError | undefined;
    if (this.fallsBack(current, kind)) {
      const fell = await this.fallBack(current, kind, detail);
      this.check();
      if (fell.moved) return;
      routing = withStep(current.routing, fell.step);
      fallbackError = fell.error;
    }
    this.store.transition(
      id,
      "failed",
      {
        error: fallbackError ?? { code: providerFailure(detail, kind).code, message: detail, kind },
        cost: { usd: 0, currency: "USD", basis: "none", verified: false },
        ...(routing ? { routing } : {}),
      },
      "the provider refused the request",
      { release: true },
    );
  }

  // ── async operations: poll and collect ──────────────────────────────────

  private async poll(jobId: string): Promise<void> {
    const job = this.require(jobId);
    const handle = job.external?.handle;
    if (!handle) return;
    let generator: VideoGenerator;
    let state: VideoJobState;
    try {
      generator = await this.openGenerator(handle.provider, job.request.cwd);
      this.check();
      state = await generator.getVideoJob(handle);
    } catch (error) {
      if (error instanceof Halted) throw error;
      this.notePollError(job, error);
      return;
    }
    this.check();
    this.pollErrors.delete(jobId);
    const current = this.require(jobId);
    if (state.status === "completed") return this.collect(current, generator, state);
    if (state.status === "failed") return this.finishExternal(current, "failed", state);
    if (state.status === "cancelled") return this.finishExternal(current, "cancelled", state);
  }

  /** A read error leaves the state alone; a non-retryable one is recorded once as an event. */
  private notePollError(job: Job, error: unknown): void {
    const retryable = isProviderError(error) ? error.retryable : false;
    const message = messageOf(error);
    this.log(`job ${job.id}: poll failed: ${message}`);
    if (retryable || this.pollErrors.get(job.id) === message) return;
    this.pollErrors.set(job.id, message);
    this.store.appendEvent(job.id, "poll_failed", { message, ...(isProviderError(error) ? { kind: error.kind } : {}) });
  }

  /** Take a reported charge the first time it is seen: store it, then meter it once. */
  private newUsage(job: Job, state: VideoJobState): VideoUsage | undefined {
    return state.usage && !job.usage ? state.usage : undefined;
  }

  private async finishExternal(job: Job, to: "failed" | "cancelled", state: VideoJobState): Promise<void> {
    const usage = this.newUsage(job, state);
    const target: JobState = to === "cancelled" && job.state === "collecting" ? "failed" : to;
    const message = state.error?.message ?? (to === "cancelled" ? "The provider cancelled the job." : "The provider job failed.");
    const patch: JobPatch = {};
    if (usage) {
      patch.usage = usage;
      const cost = reportedCost(usage);
      if (cost) patch.cost = cost;
    }
    if (target === "failed") {
      patch.error = { code: to === "cancelled" ? "PROVIDER_JOB_CANCELLED" : PROVIDER_JOB_FAILED, message, ...(state.error?.kind ? { kind: state.error.kind } : {}) };
    }
    const reason =
      to === "cancelled" ? (job.state === "cancel_requested" ? "the provider confirmed the cancel" : "the provider cancelled the job") : "the provider reported the job failed";
    // The provider says the job ended without a result: only a charge it reported is spend.
    const charged = patch.cost ?? (job.usage ? reportedCost(job.usage) : undefined);
    const budget = settleUnfinished(job, charged, false);
    if (job.request.outcome && to === "failed" && job.state !== "cancel_requested") {
      // A provider job that failed is an attempt that ended: the loop decides what follows.
      if (usage) recordUsage(usage);
      await this.settleTake(job, "failed", undefined, usage, message);
      this.check();
      const current = this.require(job.id);
      const receipt = await this.failedAttemptReceipt(current, {
        provider: job.provider,
        model: job.model,
        inputs: [],
        outputs: [],
        cost: charged ?? NO_CHARGE,
        error: patch.error ?? { code: PROVIDER_JOB_FAILED, message },
      });
      this.check();
      await this.afterAttempt(current, { receipt, budget, patch: { ...patch, cost: charged ?? NO_CHARGE }, ambiguous: false, done: reason, failed: reason });
      return;
    }
    const done = this.store.transition(job.id, target, patch, reason, budget);
    if (usage) recordUsage(usage);
    await this.settleTake(done, "failed", undefined, usage, message);
  }

  private async collect(job: Job, generator: VideoGenerator, state: VideoJobState): Promise<void> {
    const id = job.id;
    const handle = job.external!.handle!;
    const usage = this.newUsage(job, state);
    if (job.state !== "collecting") {
      const reason = job.state === "cancel_requested" ? "the provider finished before the cancel took effect" : "the provider reported completion";
      // A cancel that did not take effect leaves no error behind.
      const patch: JobPatch = { ...(usage ? { usage } : {}), ...(job.state === "cancel_requested" ? { error: null } : {}) };
      job = this.store.transition(id, "collecting", patch, reason);
    } else if (usage) {
      job = this.store.patchJob(id, { usage }, { type: "usage_recorded" });
    }
    if (usage) recordUsage(usage);

    let download: VideoDownload;
    try {
      download = generator.fetchVideo ? await generator.fetchVideo(handle, state) : { bytes: await generator.downloadVideo(handle, state) };
    } catch (error) {
      this.check();
      // A transient failure stays in collecting: the next tick polls and downloads again.
      if (isProviderError(error) && error.retryable) {
        this.log(`job ${id}: download failed, will retry: ${messageOf(error)}`);
        return;
      }
      this.store.transition(
        id,
        "failed",
        { error: { code: ARTIFACT_DOWNLOAD_FAILED, message: `Downloading the result failed: ${messageOf(error)}`, ...(isProviderError(error) ? { kind: error.kind } : {}) } },
        "the download failed",
      );
      return;
    }
    this.check();

    const params = job.request.params;
    const output = typeof params.output === "string" ? resolve(job.request.cwd, params.output) : undefined;
    const ctx: ExecutionContext = { cwd: job.request.cwd, via: job.request.via, stateDir: this.stateDir, allowedRoots: this.allowedRoots };
    const outputMime = output ? mimeForExtension(output) : undefined;
    let ref: ArtifactRef;
    try {
      ref = await putArtifact(this.stateDir, download.bytes, {
        declaredBytes: download.declaredBytes,
        declaredSha256: download.declaredSha256,
        mimeType: outputMime ?? "video/mp4",
      });
    } catch (error) {
      if (!(error instanceof ArtifactIntegrityError)) throw error;
      this.check();
      this.store.transition(
        id,
        "failed",
        { error: { code: ARTIFACT_INTEGRITY_FAILED, message: `${error.message}. Nothing was stored; \`vibe job retry ${id}\` downloads again without submitting.` } },
        "the download failed verification",
      );
      return;
    }
    this.check();
    const stored: JobArtifact = { hash: { algorithm: "sha256", value: ref.sha256 }, bytes: ref.bytes, mimeType: ref.mimeType, path: ref.path, storePath: ref.path };

    let delivered = ref.path;
    if (output) {
      const problem = await this.deliver(ref, params.output as string, ctx, this.replaceableOutput(job));
      this.check();
      if (problem) {
        this.store.transition(
          id,
          "failed",
          { error: { code: OUTPUT_DELIVERY_FAILED, message: `${problem} The verified artifact is kept at ${ref.path}.` }, artifacts: [stored] },
          "the output could not be written",
        );
        return;
      }
      delivered = output;
    }

    await this.settleTake(job, "completed", delivered, job.usage ?? state.usage);
    this.check();
    const descriptor = getCapability(job.operation);
    if (!descriptor) throw new Error(`No capability for ${job.operation}`);
    const startedAt = new Date([...job.history].reverse().find((h) => h.to === "submitting")?.at ?? job.createdAt);
    const outcome: Outcome = {
      provider: handle.provider,
      model: handle.model,
      inputs: [],
      outputs: [{ path: delivered, mimeType: outputMime ?? ref.mimeType }],
      cost: await this.costOf(this.require(id)),
      ...(job.takeId ? { takeId: job.takeId } : {}),
    };
    let receipt = await buildReceipt(descriptor, params, outcome, startedAt, newExecutionId(this.now()), this.receiptOptions(job));
    this.check();
    const current = this.require(id);
    // The provider produced the result, so it billed it, whether or not the result passes validation.
    const budget = receipt.status === "completed" ? settleFinished(current, receipt.cost) : settleUnfinished(current, receipt.cost, true);
    receipt = withAccounting(receipt, accountingFor(current, receipt.cost, budget));
    const artifacts: JobArtifact[] = [{ ...stored, path: delivered }];
    if (current.request.outcome) {
      // The provider produced it and billed it: settled as above, and the loop decides what follows.
      await this.afterAttempt(current, {
        receipt,
        budget,
        patch: { artifacts, cost: receipt.cost },
        ambiguous: false,
        done: "the result was downloaded and verified",
        failed: "the result failed validation",
      });
      return;
    }
    if (receipt.status === "completed") {
      this.store.transition(id, "completed", { receipt, artifacts, cost: receipt.cost }, "the result was downloaded and verified", budget);
    } else {
      this.store.transition(
        id,
        "failed",
        { receipt, artifacts, cost: receipt.cost, error: receipt.error ?? { code: "VALIDATION_FAILED", message: "The result failed validation." } },
        "the result failed validation",
        budget,
      );
    }
  }

  /**
   * Copy a verified artifact to the requested output without replacing
   * anything; a string says why it could not. The output is checked again
   * here, before and after its directory is made: the job may finish long
   * after it was accepted, and the workspace may have changed since. A
   * later attempt under an outcome contract (`replace`) may replace the
   * file an earlier attempt delivered there, while it still holds exactly
   * the bytes recorded for it.
   */
  private async deliver(ref: ArtifactRef, raw: string, ctx: ExecutionContext, replace?: { path: string; sha256: string }): Promise<string | undefined> {
    const checked = resolveFileParam("output", raw, ctx, "output");
    if ("failure" in checked) return `${checked.failure.error}`;
    const output = checked.path;
    try {
      await mkdir(dirname(output), { recursive: true });
      // MCP writes stay in the workspace, HTTP writes in the root the output was allowed by.
      const root = writeRootOf(output, ctx);
      if (root === undefined) {
        await copyFile(ref.path, output, constants.COPYFILE_EXCL);
        return undefined;
      }
      let target: string;
      try {
        target = confinedTarget(output, root);
      } catch {
        return `${raw} now points outside the workspace (${root}); nothing was written there.`;
      }
      await copyFile(ref.path, target, constants.COPYFILE_EXCL);
      try {
        await confirmLanded(target, root);
      } catch {
        return `${raw} moved outside the workspace (${root}) while it was written; what was written was removed.`;
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        // A collect that was interrupted after the copy left these same bytes (in a real file, not a link).
        if (!(await lstat(output)).isSymbolicLink()) {
          const held = (await hashFile(output)).sha256;
          if (held === ref.sha256) return undefined;
          if (replace !== undefined && replace.path === output && held === replace.sha256) return this.replaceDelivered(ref, raw, output, ctx);
        }
        return `${output} already exists with other content; it was not replaced.`;
      }
      return `Could not write ${output}: ${messageOf(error)}.`;
    }
  }

  /**
   * Replace the file an earlier attempt delivered at `output` with a
   * verified artifact: written beside it, then renamed over it, so the
   * output always holds one attempt's whole bytes.
   */
  private async replaceDelivered(ref: ArtifactRef, raw: string, output: string, ctx: ExecutionContext): Promise<string | undefined> {
    const root = writeRootOf(output, ctx);
    let target = output;
    if (root !== undefined) {
      try {
        target = confinedTarget(output, root);
      } catch {
        return `${raw} now points outside the workspace (${root}); nothing was written there.`;
      }
    }
    const beside = join(dirname(target), `.${basename(target)}.next-${randomBytes(4).toString("hex")}`);
    try {
      await copyFile(ref.path, beside, constants.COPYFILE_EXCL);
      await rename(beside, target);
    } catch (error) {
      await rm(beside, { force: true });
      return `Could not replace ${output}: ${messageOf(error)}.`;
    }
    if (root !== undefined) {
      try {
        await confirmLanded(target, root);
      } catch {
        return `${raw} moved outside the workspace (${root}) while it was written; what was written was removed.`;
      }
    }
    return undefined;
  }

  /** The receipt cost: the take's figure, else the reported charge, else the estimate made at submit. */
  private async costOf(job: Job): Promise<ReceiptCost> {
    if (job.takeId) {
      const found = await readTake(job.takeId, [takeStoreFor(job.request.cwd), globalTakeStore()]);
      if (found) {
        const basis = found.take.cost.basis;
        return { usd: found.take.cost.usd, currency: "USD", basis, verified: basis === "reported" || basis === "metered" };
      }
    }
    const reported = job.usage ? reportedCost(job.usage) : undefined;
    return reported ?? job.cost ?? { usd: 0, currency: "USD", basis: "none", verified: false };
  }

  /** Settle the take recorded at submit, once (a settled take is left alone). */
  private async settleTake(job: Job, status: "completed" | "failed", outputPath: string | undefined, usage: VideoUsage | undefined, error?: string): Promise<void> {
    if (!job.takeId) return;
    try {
      const settled = await settleSubmittedTake({ takeId: job.takeId, cwd: job.request.cwd, status, outputPath, usage, error });
      this.check();
      if (settled?.settled) this.store.appendEvent(job.id, "take_settled", { takeId: job.takeId, status });
    } catch (err) {
      if (err instanceof Halted) throw err;
      this.store.appendEvent(job.id, "take_settle_failed", { takeId: job.takeId, message: messageOf(err) });
    }
  }

  // ── cancel and retry ────────────────────────────────────────────────────

  async cancel(jobId: string): Promise<EngineResult<{ job: Job }>> {
    return this.notify(await this.cancelJob(jobId));
  }

  private async cancelJob(jobId: string): Promise<EngineResult<{ job: Job }>> {
    let job = this.store.getJob(jobId);
    if (!job) return { ok: false, failure: this.notFound(jobId) };
    if (job.state === "waiting_external" || job.state === "cancel_requested") {
      // Let a poll in flight finish first; it may have moved the job on.
      const inFlight = this.tasks.get(jobId);
      if (inFlight) await inFlight;
      job = this.require(jobId);
    }
    switch (job.state) {
      case "queued":
        return { ok: true, job: this.store.transition(jobId, "cancelled", {}, "cancelled before it started", { release: true }) };
      case "waiting_approval":
        return { ok: true, job: this.store.transition(jobId, "cancelled", {}, "withdrawn before it was approved", { release: true }) };
      case "cancel_requested":
        return { ok: true, job };
      case "waiting_external": {
        const waiting = job;
        let result: EngineResult<{ job: Job }> | undefined;
        await this.launch(jobId, async () => {
          result = await this.cancelExternal(waiting);
        });
        return result ?? { ok: false, failure: jobError("CANCEL_NOT_CONFIRMED", `Job ${jobId} was not cancelled.`) };
      }
      case "running":
      case "submitting":
      case "collecting":
        return {
          ok: false,
          failure: jobError(
            "JOB_NOT_CANCELLABLE",
            `Job ${jobId} is ${job.state} and cannot be cancelled now.`,
            job.state === "collecting" ? "The provider already finished; the result is being stored." : "Try again once it is waiting on the provider, or let it finish.",
          ),
        };
      case "unknown_external_state":
        return {
          ok: false,
          failure: jobError(
            "JOB_NOT_CANCELLABLE",
            `Job ${jobId} is in unknown_external_state: the provider never returned a job id, so there is nothing to cancel.`,
            "Check the provider's dashboard and cancel it there if it is running.",
          ),
        };
      default:
        return { ok: false, failure: jobError("JOB_ALREADY_TERMINAL", `Job ${jobId} is already ${job.state}; there is nothing to cancel.`) };
    }
  }

  private async cancelExternal(job: Job): Promise<EngineResult<{ job: Job }>> {
    const handle = job.external?.handle;
    if (!handle) return this.cancelFailed(job, "CANCEL_FAILED", "the job has no stored provider handle");
    let generator: VideoGenerator;
    try {
      generator = await this.openGenerator(handle.provider, job.request.cwd);
    } catch (error) {
      return this.cancelFailed(job, "CANCEL_FAILED", messageOf(error));
    }
    if (!generator.cancelVideoJob) {
      return this.cancelFailed(
        job,
        "CANCEL_NOT_SUPPORTED",
        `${handle.provider} has no cancel API; the job keeps running at the provider and is collected when it finishes`,
      );
    }
    try {
      await generator.cancelVideoJob(handle);
    } catch (error) {
      this.check();
      return this.cancelFailed(job, "CANCEL_REFUSED", `${handle.provider} did not cancel job ${handle.id}: ${messageOf(error)}`, isProviderError(error) ? error.kind : undefined);
    }
    this.check();
    const current = this.require(job.id);
    if (current.state !== "waiting_external") return { ok: true, job: current };
    return { ok: true, job: this.store.transition(job.id, "cancel_requested", { cancelError: null }, "the provider accepted the cancel") };
  }

  private cancelFailed(job: Job, code: string, message: string, kind?: string): EngineResult<{ job: Job }> {
    const cancelError: JobError = { code, message, ...(kind ? { kind } : {}) };
    const updated = this.store.patchJob(job.id, { cancelError }, { type: "cancel_failed", data: { ...cancelError } });
    return {
      ok: false,
      failure: jobError(
        "CANCEL_NOT_CONFIRMED",
        `Job ${job.id} was not cancelled: ${message}.`,
        `The job stays ${updated.state}; see the cancel error with: vibe job inspect ${job.id}`,
        { job: updated as unknown as Record<string, unknown> },
      ),
    };
  }

  async retry(jobId: string, options: { acknowledgeUnknown?: boolean } = {}): Promise<EngineResult<{ job: Job }>> {
    return this.notify(await this.retryJob(jobId, options));
  }

  private async retryJob(jobId: string, options: { acknowledgeUnknown?: boolean }): Promise<EngineResult<{ job: Job }>> {
    const job = this.store.getJob(jobId);
    if (!job) return { ok: false, failure: this.notFound(jobId) };
    const recollect = job.state === "failed" && Boolean(job.external?.handle) && job.error !== null && RECOLLECT_CODES.has(job.error.code);
    if (!recollect && job.state !== "failed" && job.state !== "cancelled" && job.state !== "unknown_external_state") {
      return {
        ok: false,
        failure: jobError("JOB_NOT_RETRYABLE", `Job ${jobId} is ${job.state}; only failed, cancelled, or unknown_external_state jobs can be retried.`),
      };
    }
    // The attempt limit first: past it nothing is checked, written, or sent.
    const overLimit = this.attemptsDenied(job);
    if (overLimit) return { ok: false, failure: overLimit };
    const contract = job.request.outcome;
    if (!recollect && contract !== undefined && job.attempts >= attemptLimit(contract)) {
      return {
        ok: false,
        failure: jobError(
          "JOB_NOT_RETRYABLE",
          `Job ${jobId} made ${job.attempts} attempt(s), and its outcome contract allows ${attemptLimit(contract)}; nothing was sent.`,
          "Submit a new job to try again, with a contract that allows more attempts (outcome.attempts.max).",
          { jobId, attempts: job.attempts, max: attemptLimit(contract) },
        ),
      };
    }

    if (recollect) {
      // The provider already finished: collect again from the same external id, with the hold the job still has.
      const retried = this.store.transition(jobId, "waiting_external", { error: null, cancelError: null }, "retry");
      this.schedule();
      return { ok: true, job: this.store.getJob(jobId) ?? retried };
    }
    const reason = job.state === "unknown_external_state" ? "acknowledged_retry" : "retry";
    if (reason === "acknowledged_retry" && !options.acknowledgeUnknown) {
      return {
        ok: false,
        failure: jobError(
          "RETRY_NEEDS_ACKNOWLEDGEMENT",
          `Job ${jobId} is in unknown_external_state: the provider may already have accepted and billed the first submit, so a retry can start (and bill) a second job.`,
          `Check the provider's dashboard first. To submit again anyway: vibe job retry ${jobId} --acknowledge-unknown`,
        ),
      };
    }

    // A new attempt is checked and priced again, and takes its own reservation.
    const { operation } = job.request;
    // A retry of a routed job is decided afresh: every candidate may run again.
    // Under an outcome contract it may replace the output the job delivered, as its dispatch will see it.
    const prepared = await this.prepareAttempt(job, job.attempts + 1, []);
    if (!prepared.ok) return { ok: false, failure: prepared.failure };
    // The contract's spend limit covers every attempt of the execution: a retry joins the attempts made so far.
    const overSpend = contract !== undefined ? contractSpendRefusal(contract, prepared.estimate, job.outcome?.attempts ?? []) : undefined;
    if (overSpend) {
      return {
        ok: false,
        failure: jobError(
          "JOB_NOT_RETRYABLE",
          `Job ${jobId}: ${overSpend.message} Nothing was sent.`,
          "Submit a new job to try again, with a contract whose outcome.maxSpendUsd covers another attempt.",
          {
            jobId,
            maxSpendUsd: contract?.maxSpendUsd,
            ...(overSpend.estimateUsd !== undefined ? { estimateUsd: overSpend.estimateUsd } : {}),
            ...(overSpend.remainingUsd !== undefined ? { remainingUsd: overSpend.remainingUsd } : {}),
          },
        ),
      };
    }
    // The earlier bytes stay in the artifact store before the next attempt may replace the file.
    if (contract !== undefined) await this.keepArtifacts(job.artifacts);
    const current = this.require(jobId);
    if (current.state !== job.state) {
      return { ok: false, failure: jobError("JOB_NOT_RETRYABLE", `Job ${jobId} moved to ${current.state} while the retry was checked; try again.`) };
    }
    const decision = prepared.decision;
    const reserve = reservationFor(prepared.estimate, prepared.policy, this.runBudgetOf(current));
    // Without a new reservation, a hold the previous attempt kept (it may have been billed) is committed.
    const budget: TransitionBudget | undefined = reserve ? { reserve } : commitHeld(current);
    const target = decision.outcome === "approval_required" ? "waiting_approval" : "queued";
    const routed = isRouted(current.request) ? { provider: prepared.provider, model: prepared.model } : {};
    const estimateUsd = prepared.estimate.status === "estimated" ? prepared.estimate.usd : undefined;
    let retried: Job;
    try {
      retried = this.store.transition(
        jobId,
        target,
        {
          error: null,
          cancelError: null,
          external: null,
          takeId: null,
          receipt: null,
          // Under an outcome contract the delivered output stays the job's, so the next attempt may replace it.
          artifacts: contract !== undefined ? current.artifacts : [],
          usage: null,
          estimate: prepared.estimate,
          policy: decision,
          routing: prepared.routing,
          ...routed,
          // The evidence of the attempts made so far stays, with the last receipt, so the loop may go on
          // and a refusal at dispatch or a rejection ends the job with them.
          ...(current.outcome
            ? {
                outcome: {
                  attempts: current.outcome.attempts,
                  pending: { attempt: current.attempts + 1, ...(estimateUsd !== undefined ? { estimateUsd } : {}), ...(target === "waiting_approval" ? { waiting: "approval" as const } : {}) },
                  ...(current.receipt ? { receipt: current.receipt } : {}),
                },
              }
            : {}),
        },
        reason,
        budget,
      );
    } catch (error) {
      if (error instanceof JobStoreError && error.code === "BUDGET_EXCEEDED") return { ok: false, failure: budgetExceeded(error, operation) };
      throw error;
    }
    retried = this.recordRouting(retried, prepared.routing);
    if (prepared.policy) retried = this.recordDecision(retried, decision, prepared.estimate);
    this.schedule();
    return { ok: true, job: this.store.getJob(jobId) ?? retried };
  }

  /**
   * The workflow run a job belongs to, with the budget its stored run record
   * declares. A job of a run whose record is missing draws on no run budget.
   */
  private runBudgetOf(job: Job): RunBudget | undefined {
    if (!job.workflow) return undefined;
    const run = this.store.getWorkflowRun(job.workflow.runId);
    return { runId: job.workflow.runId, budgetUsd: run?.budgetUsd ?? null };
  }

  /** The policy's refusal of one more attempt of `job`, if its maximum attempts is reached. */
  private attemptsDenied(job: Job): StructuredError | undefined {
    const loaded = loadPolicy(this.stateDir);
    // An unreadable policy is refused by the contract when the retry is checked.
    if (!loaded.ok || loaded.policy?.maxAttempts === undefined) return undefined;
    const descriptor = getCapability(job.operation);
    const entry = descriptor?.providers.find((p) => p.id === job.provider);
    const verdict = evaluatePolicy(
      { maxAttempts: loaded.policy.maxAttempts },
      {
        operation: job.operation,
        provider: job.provider,
        model: job.model,
        location: entry?.location ?? descriptor?.location ?? "remote",
        mock: entry?.mock ?? false,
        estimate: job.estimate ?? { status: "unknown", basis: "none", source: "job" },
        attempts: job.attempts + 1,
      },
    );
    return verdict.ok ? undefined : { ...verdict.failure, data: { ...verdict.failure.data, jobId: job.id } };
  }

  // ── approval ────────────────────────────────────────────────────────────

  async approve(jobId: string, via: JobVia): Promise<EngineResult<{ job: Job }>> {
    return this.notify(await this.approveJob(jobId, via));
  }

  private async approveJob(jobId: string, via: JobVia): Promise<EngineResult<{ job: Job }>> {
    // An approval threshold an agent could clear itself would be no control: an agent over MCP never approves.
    // The user at the CLI may, and over HTTP whoever holds the runtime's approval token (the server checks it).
    if (via === "mcp") {
      return {
        ok: false,
        failure: policyError(
          "APPROVAL_NOT_ALLOWED",
          `Job ${jobId} can be approved only by the user from the CLI, not via ${via}.`,
          `Ask the user to run: vibe job approve ${jobId}`,
          { jobId, via },
        ),
      };
    }
    const job = this.store.getJob(jobId);
    if (!job) return { ok: false, failure: this.notFound(jobId) };
    if (job.state !== "waiting_approval") return { ok: false, failure: this.notWaiting(job) };
    const at = this.now().toISOString();
    const policy: PolicyDecision = { ...(job.policy ?? NO_POLICY), approvedBy: { via, at } };
    const approved = this.store.transition(jobId, "queued", { policy }, "approved");
    this.store.appendEvent(jobId, "approved", { via, at });
    this.schedule();
    return { ok: true, job: this.store.getJob(jobId) ?? approved };
  }

  async reject(jobId: string, via: JobVia, reason?: string): Promise<EngineResult<{ job: Job }>> {
    return this.notify(await this.rejectJob(jobId, via, reason));
  }

  private async rejectJob(jobId: string, via: JobVia, reason?: string): Promise<EngineResult<{ job: Job }>> {
    const job = this.store.getJob(jobId);
    if (!job) return { ok: false, failure: this.notFound(jobId) };
    if (job.state !== "waiting_approval") return { ok: false, failure: this.notWaiting(job) };
    const why = reason?.trim();
    if (job.outcome?.pending) {
      // The next attempt of an improvement loop: the job ends with the evidence so far and the last attempt's receipt.
      const message = `The next attempt (${job.outcome.pending.attempt}) was rejected via ${via}${why ? `: ${why}` : ""}. Nothing more was sent to the provider, and its reservation was released.`;
      const ended = this.loopEnded(job, "approval_rejected", { message });
      const last = job.outcome.receipt?.error;
      const error: JobError = last ? { code: last.code, message: `${last.message} ${message}`, ...(last.kind ? { kind: last.kind } : {}) } : { code: JOB_REJECTED, message };
      const rejected = this.store.transition(jobId, "failed", { ...ended, error }, "rejected", { release: true });
      this.store.appendEvent(jobId, "rejected", { via, ...(why ? { reason: why } : {}) });
      this.store.appendEvent(jobId, "improvement_stopped", { stopReason: "approval_rejected", attempts: job.outcome.attempts.length, message });
      return { ok: true, job: this.store.getJob(jobId) ?? rejected };
    }
    const error: JobError = {
      code: JOB_REJECTED,
      message: `Rejected via ${via}${why ? `: ${why}` : ""}. Nothing was sent to the provider, and its reservation was released.`,
    };
    const rejected = this.store.transition(jobId, "cancelled", { error }, "rejected", { release: true });
    this.store.appendEvent(jobId, "rejected", { via, ...(why ? { reason: why } : {}) });
    return { ok: true, job: this.store.getJob(jobId) ?? rejected };
  }

  private notWaiting(job: Job): StructuredError {
    return jobError(
      "JOB_NOT_WAITING_APPROVAL",
      `Job ${job.id} is ${job.state}, not waiting for approval; only a waiting_approval job can be approved or rejected.`,
      "List the jobs that wait with: vibe job list --state waiting_approval",
      { jobId: job.id, state: job.state },
    );
  }

  budget(): BudgetSnapshot {
    const loaded = loadPolicy(this.stateDir);
    return this.store.budget(loaded.ok ? (loaded.policy?.maxSpendUsd ?? null) : null);
  }

  private notFound(jobId: string): StructuredError {
    return { ...notFoundError(jobId), code: "JOB_NOT_FOUND", error: `No job ${jobId}.`, suggestion: "List jobs with: vibe job list" };
  }

  // ── recovery ────────────────────────────────────────────────────────────

  /**
   * Jobs waiting for approval stay as they are, and every reservation comes
   * back from the journal untouched: only a job that ran locally and was cut
   * off is failed, which releases what it held (nothing, since local work
   * reserves nothing). A paid call cut off keeps its hold.
   */
  async recover(): Promise<RecoveryReport> {
    const actions: RecoveryAction[] = [];
    const resumed: string[] = [];
    for (const job of this.store.listJobs().sort(byAge)) {
      if (job.state === "running") {
        if (this.ranLocally(job)) {
          const reason = "recovery: the runtime stopped while the job was running";
          this.store.transition(
            job.id,
            "failed",
            {
              error: {
                code: RUNTIME_INTERRUPTED,
                message: `The runtime stopped while this job was running, so it did not finish. Run \`vibe job retry ${job.id}\` to run it again.`,
              },
            },
            reason,
            { release: true },
          );
          actions.push({ jobId: job.id, from: "running", to: "failed", reason });
        } else {
          const reason = "recovery: the runtime stopped during a paid provider call";
          this.store.transition(job.id, "unknown_external_state", { error: mayHaveBilled(job.id, job.provider, "the runtime stopped during the call") }, reason);
          actions.push({ jobId: job.id, from: "running", to: "unknown_external_state", reason });
        }
      } else if (job.state === "submitting") {
        const reason = "recovery: the runtime stopped while the submit was in flight";
        this.store.transition(
          job.id,
          "unknown_external_state",
          {
            error: mayHaveBilled(job.id, job.provider, "the runtime stopped before the provider's answer was stored"),
            cost: { usd: job.cost?.usd ?? 0, currency: "USD", basis: "estimate", verified: false },
          },
          reason,
        );
        actions.push({ jobId: job.id, from: "submitting", to: "unknown_external_state", reason });
      } else if (POLLED_STATES.includes(job.state)) {
        this.store.appendEvent(job.id, "recovered", { state: job.state, action: "resume polling with the stored provider handle" });
        resumed.push(job.id);
      }
    }
    const linkedTakes = await this.linkTakes();
    const sweptTemp = await sweepTemp(this.stateDir);
    return { actions, resumed, sweptTemp, linkedTakes };
  }

  /**
   * A stop between the move to waiting_external and the take link leaves
   * the take (recorded right after the submit returns) unknown to the job,
   * so it would never be settled. Find it by the provider job it names,
   * link it, and settle it if the job already ended. When the stop came
   * before the take was written, there is none to find: the job says so in
   * an event, and its cost stays on the job.
   */
  private async linkTakes(): Promise<string[]> {
    const linked: string[] = [];
    const orphans = this.store.listJobs().filter((job) => !job.takeId && job.external?.id && job.state !== "queued" && job.state !== "submitting");
    if (orphans.length === 0) return linked;
    const takesByStore = new Map<string, Take[]>();
    for (const job of orphans.sort(byAge)) {
      const store = takeStoreFor(job.request.cwd);
      let takes = takesByStore.get(store.dir);
      if (!takes) {
        takes = await listTakes(store).catch(() => []);
        takesByStore.set(store.dir, takes);
      }
      const external = job.external!;
      const take = takes.find((t) => t.session?.id === external.id && t.session.provider === external.provider);
      if (!take) {
        if (!this.store.events(job.id).some((event) => event.type === "take_missing")) {
          this.store.appendEvent(job.id, "take_missing", { message: "The runtime stopped before this job's take was recorded; its cost is kept on the job only." });
        }
        continue;
      }
      const withTake = this.store.patchJob(job.id, { takeId: take.id }, { type: "take_recorded", data: { takeId: take.id, recovered: true } });
      linked.push(job.id);
      const usage = withTake.usage ?? undefined;
      if (withTake.state === "completed") {
        await this.settleTake(withTake, "completed", withTake.artifacts[0]?.path, usage);
      } else if (withTake.state === "cancelled" || (withTake.state === "failed" && withTake.error && !RECOLLECT_CODES.has(withTake.error.code))) {
        await this.settleTake(withTake, "failed", undefined, usage, withTake.error?.message ?? "The provider job did not finish.");
      }
    }
    return linked;
  }

  /**
   * True when a job runs on this machine, for the local concurrency limit:
   * the location its routing decision gives the provider it runs on (or the
   * winner), else the `ranLocally` rule.
   */
  private runsLocally(job: Job): boolean {
    const routing = job.routing;
    if (routing) {
      const candidate = routing.candidates.find((entry) => entry.provider === (job.provider ?? null));
      const location = candidate?.location ?? routing.winner?.location;
      if (location !== undefined) return location === "local";
    }
    return this.ranLocally(job);
  }

  /** True when an interrupted run cost nothing outside this machine: a local operation, or a mock, free, or local provider. */
  private ranLocally(job: Job): boolean {
    const descriptor = getCapability(job.operation);
    if (!descriptor || descriptor.providers.length === 0) return true;
    const provider = job.provider ?? (typeof job.request.params.provider === "string" ? job.request.params.provider : undefined);
    const entry = descriptor.providers.find((p) => p.id === provider);
    return entry !== undefined && (entry.mock || entry.cost === "free" || entry.location === "local");
  }
}

export function createJobEngine(options: JobEngineOptions): JobEngine {
  return new Engine(options);
}
