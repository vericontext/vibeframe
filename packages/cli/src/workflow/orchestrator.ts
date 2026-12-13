/**
 * The workflow orchestrator: runs workflow runs inside the runtime, the
 * job store's one writer.
 *
 * A run is a record in the job journal (`store.putWorkflowRun`), and each
 * operation step becomes a normal durable job, submitted through
 * `engine.submit` with the idempotency key
 * `workflow:<runId>:<stepId>:<first 16 hex of the request hash>` and the
 * tag `{ runId, stepId }`, so its estimate is reserved under the run's
 * budget in the same commit that creates it. A crash between the job's
 * creation and the record write is healed on the next pass: the same key
 * replays the job instead of submitting a second one.
 *
 * `advance()` takes every run that has not ended one step further: each
 * step with a job takes its status from the job; a failed job whose error
 * is retryable is retried through `engine.retry` while the step's
 * `retry.maxAttempts` allows it (the policy's maximum attempts still
 * applies); steps whose dependencies completed are skipped (a false `when`,
 * or a skipped step their params or `needs` read), held for approval (an
 * `approval` step), or submitted with their references resolved, while
 * fewer than the run's parallelism step jobs are open. Once a step failed,
 * its outcome is unknown, the budget refused a step or someone rejected
 * one, nothing new starts: the steps still running finish, and the run
 * ends `failed`, `budget_stopped` or `rejected`, its unstarted steps
 * `not_run`. A step in `unknown_external_state` is never retried or
 * resubmitted. A run whose remaining work waits only for approval is
 * `waiting_approval`; only the CLI approves.
 *
 * A step with an outcome contract hands it to its job, whose improvement
 * loop (runtime/engine.ts) makes the attempts the contract allows, so the
 * step's `retry.maxAttempts` is not applied to it. A job whose artifact
 * misses the contract ends `failed` (OUTCOME_UNMET): the step fails, its
 * dependents do not run on that artifact, and the run does not complete.
 *
 * `resume` continues a run that ended without completing, keeping what
 * already succeeded: a completed step whose request is unchanged, whose
 * input files still hash to what was recorded when it was submitted, and
 * whose outputs still hash to what was recorded is reused; one whose
 * request or input files changed runs again as a new job with its
 * dependents; one whose outputs changed or vanished refuses the resume
 * (`WORKFLOW_OUTPUT_CHANGED`) rather than spend again; a failed step is
 * retried as the same job when its request and input files are unchanged.
 *
 * Every record write and decision runs one at a time, so a pass, an
 * approval and a resume never interleave.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { jobError, policyError, providerFailure, workflowError, type StructuredError, type WorkflowErrorCode } from "../commands/output.js";
import { getCapability } from "../execution/capabilities.js";
import { hashJobRequest, type Job, type JobError, type JobRequest, type JobStore, type JobVia } from "../jobs/store.js";
import { newWorkflowRunId, type WorkflowRunError, type WorkflowRunRecord, type WorkflowRunStatus, type WorkflowStepState, type WorkflowStepStatus } from "../jobs/workflow-runs.js";
import { JOB_REJECTED, type EngineResult, type JobEngine } from "../runtime/engine.js";
import { hashFile } from "../takes/take.js";
import { planWorkflow } from "./plan.js";
import { buildWorkflowReceipt, type WorkflowEndStatus } from "./receipt.js";
import { evaluateWhen, parseTemplate, resolveParams, templateReferences } from "./resolve.js";
import { APPROVAL_OPERATION, type NormalizedStep, type NormalizedWorkflow, type StepState } from "./types.js";
import { insideAllowedRoots, validateSteps, validateWorkflow, type WorkflowContext } from "./validate.js";

export interface WorkflowStartInput {
  /** The parsed workflow definition. Untrusted: it is validated again here. */
  definition: unknown;
  /** Input values as given (text from a CLI is coerced to the declared type). */
  inputs?: Record<string, unknown>;
  /** Relative paths in the definition and inputs resolve against this directory. */
  cwd: string;
  via: JobVia;
  /** The file the definition was read from. */
  sourcePath?: string | null;
}

export interface WorkflowResumeInput extends WorkflowStartInput {
  /** The run to resume. Default: the newest run of the same workflow name in the same directory. */
  runId?: string;
}

export type OrchestratorResult<T> = ({ ok: true } & T) | { ok: false; failure: StructuredError };

export interface WorkflowOrchestrator {
  /** Validate the definition and start a new run. */
  start(input: WorkflowStartInput): Promise<OrchestratorResult<{ run: WorkflowRunRecord }>>;
  /**
   * Continue a run that ended without completing (see the module comment).
   * `resumed` is false when there was nothing to resume: the run completed
   * (its stored receipt stands) or is still running. `reused` lists, in
   * plan order, the completed steps the resume kept rather than ran again
   * (empty when nothing was resumed).
   */
  resume(input: WorkflowResumeInput): Promise<OrchestratorResult<{ run: WorkflowRunRecord; resumed: boolean; reused: string[] }>>;
  /** Approve the steps of a run that wait for approval (one, with `step`). CLI only. */
  approve(runId: string, options: { step?: string; via: JobVia }): Promise<OrchestratorResult<{ run: WorkflowRunRecord; steps: string[] }>>;
  /** Reject the steps of a run that wait for approval (one, with `step`): the run ends `rejected` without running what follows. */
  reject(runId: string, options: { step?: string; via: JobVia; reason?: string }): Promise<OrchestratorResult<{ run: WorkflowRunRecord; steps: string[] }>>;
  /** One pass over every run that has not ended. Resolves once a pass that started after the call is done; never rejects. */
  advance(): Promise<void>;
  /** Continue the runs a stopped runtime left open. Run once, after the engine's recovery. */
  recover(): Promise<{ runs: string[] }>;
  /** Start nothing new and wait for the pass in flight. */
  drain(): Promise<void>;
  /** Stop at once: a pass in flight bails before its next write. */
  halt(): void;
}

export interface WorkflowOrchestratorOptions {
  store: JobStore;
  engine: JobEngine;
  stateDir: string;
  now?: () => Date;
  log?: (message: string) => void;
}

const ENDED: ReadonlySet<WorkflowRunStatus> = new Set(["completed", "failed", "budget_stopped", "rejected"]);

export function isRunEnded(status: WorkflowRunStatus): status is WorkflowEndStatus {
  return ENDED.has(status);
}

/** JSON with sorted keys, for a stable hash of a definition. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function definitionHash(workflow: NormalizedWorkflow): string {
  return createHash("sha256").update(canonicalJson(workflow)).digest("hex");
}

/** The idempotency key of a step's job; a step a resume ran again under a new job gets a generation suffix. */
export function stepIdempotencyKey(runId: string, stepId: string, requestHash: string, generation = 0): string {
  const key = `workflow:${runId}:${stepId}:${requestHash.slice(0, 16)}`;
  return generation > 0 ? `${key}:${generation}` : key;
}

function workflowOf(run: WorkflowRunRecord): NormalizedWorkflow {
  return run.definition as unknown as NormalizedWorkflow;
}

/** A step's status as its job stands. */
function statusOfJob(job: Job): WorkflowStepStatus {
  switch (job.state) {
    case "waiting_approval":
      return "waiting_approval";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return job.error?.code === JOB_REJECTED ? "rejected" : "failed";
    case "unknown_external_state":
      return "unknown";
    default:
      return "running";
  }
}

function errorOfJob(job: Job, stepId: string): WorkflowRunError {
  const error: JobError = job.error ?? { code: job.state === "cancelled" ? "JOB_CANCELLED" : "EXECUTION_FAILED", message: `Job ${job.id} ended ${job.state}.` };
  return { code: error.code, message: error.message, stepId, ...(error.kind ? { kind: error.kind } : {}), data: { jobId: job.id } };
}

function errorOfFailure(failure: StructuredError, stepId: string): WorkflowRunError {
  return {
    code: failure.code,
    message: failure.error,
    stepId,
    ...(failure.errorKind ? { kind: failure.errorKind } : {}),
    ...(failure.data ? { data: failure.data } : {}),
  };
}

/** A step's state with its status (and error) taken from its job. */
function stateFromJob(state: WorkflowStepState, job: Job, stepId: string): WorkflowStepState {
  const status = statusOfJob(job);
  const next: WorkflowStepState = { ...state, status, jobId: job.id };
  delete next.error;
  if (status === "failed" || status === "rejected" || status === "unknown") next.error = errorOfJob(job, stepId);
  return next;
}

/**
 * sha256 hex of each file a step's params name for reading, by parameter.
 * A file that cannot be read gets no entry: the job reports it.
 */
async function inputHashesOf(operation: string, params: Record<string, unknown>, cwd: string): Promise<Record<string, string>> {
  const properties = getCapability(operation)?.parameters.properties ?? {};
  const hashes: Record<string, string> = {};
  for (const [name, value] of Object.entries(params)) {
    if (properties[name]?.file !== "input" || typeof value !== "string") continue;
    try {
      hashes[name] = (await hashFile(resolve(cwd, value))).sha256;
    } catch {
      continue;
    }
  }
  return hashes;
}

/** True when two sets of input hashes name the same files with the same content. */
function sameInputHashes(recorded: Record<string, string> | undefined, current: Record<string, string>): boolean {
  const before = recorded ?? {};
  const names = Object.keys(current);
  return names.length === Object.keys(before).length && names.every((name) => before[name] === current[name]);
}

/** The job request a step's resolved params make: its operation, params, directory and outcome contract. */
function stepRequest(step: NormalizedStep, params: Record<string, unknown>, cwd: string, via: JobVia): JobRequest {
  return { operation: step.operation, params, cwd, via, ...(step.outcome !== undefined ? { outcome: step.outcome } : {}) };
}

/** True when a provider failure of this kind may succeed if tried again. */
function retryable(error: JobError | null): boolean {
  return Boolean(error?.kind) && providerFailure(error!.message, error!.kind).retryable;
}

/** The steps a step's params and `needs` read: skipping one of them skips the step. A step only its condition reads is not one. */
function inputSteps(step: NormalizedStep): Set<string> {
  const ids = new Set(step.needs);
  for (const raw of Object.values(step.params)) {
    const parsed = parseTemplate(raw);
    if (!parsed.ok) continue;
    for (const ref of templateReferences(parsed.template)) if (ref.kind !== "input") ids.add(ref.step);
  }
  return ids;
}

/** What later steps can read of a finished step: its status, its first output and its result data. */
function readableState(state: WorkflowStepState, job: Job | undefined): StepState | undefined {
  if (state.status === "skipped") return { status: "skipped" };
  if (state.status !== "completed") return undefined;
  if (!job) return { status: "completed" };
  return {
    status: "completed",
    ...(job.artifacts[0] ? { output: job.artifacts[0].path } : {}),
    ...(job.receipt?.result ? { result: job.receipt.result } : {}),
  };
}

function budgetStopError(failure: StructuredError, stepId: string, run: WorkflowRunRecord): WorkflowRunError {
  const data = failure.data ?? {};
  const scope = data.scope === "workflow" ? "workflow" : "shared";
  const which = scope === "workflow" ? `the workflow's budget of $${String(data.limitUsd)}` : `the shared spend limit of $${String(data.limitUsd)}`;
  return {
    code: "WORKFLOW_BUDGET_EXCEEDED",
    message: `Step "${stepId}" was not started: its estimate of $${String(data.estimateUsd)} does not fit in the remaining $${String(data.remainingUsd)} of ${which}. The steps that fit ran; nothing after this step was sent.`,
    stepId,
    data: {
      step: stepId,
      scope,
      estimateUsd: data.estimateUsd,
      remainingUsd: data.remainingUsd,
      limitUsd: data.limitUsd,
      budgetUsd: run.budgetUsd,
      runId: run.id,
    },
  };
}

function stepFailedError(run: WorkflowRunRecord, stepId: string): WorkflowRunError {
  const state = run.steps[stepId];
  const cause = state.error;
  const message =
    state.status === "unknown"
      ? `Step "${stepId}" was sent, but whether the provider accepted it is unknown; it is not sent again on its own.${cause ? ` ${cause.message}` : ""}`
      : `Step "${stepId}" failed${cause ? `: ${cause.message}` : "."}`;
  return {
    code: "WORKFLOW_STEP_FAILED",
    message,
    stepId,
    data: {
      step: stepId,
      stepStatus: state.status,
      ...(state.jobId ? { jobId: state.jobId } : {}),
      ...(cause ? { stepError: { code: cause.code, message: cause.message, ...(cause.kind ? { kind: cause.kind } : {}) } } : {}),
    },
  };
}

function runNotFound(runId: string): StructuredError {
  return workflowError("WORKFLOW_RUN_NOT_FOUND", `No workflow run ${runId}.`, "List runs with: vibe workflow list", { runId });
}

class Orchestrator implements WorkflowOrchestrator {
  private readonly store: JobStore;
  private readonly engine: JobEngine;
  private readonly stateDir: string;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  /** The tail of the one-at-a-time queue every decision runs in. */
  private queue: Promise<unknown> = Promise.resolve();
  /** A pass queued but not started yet: a call to `advance` joins it. */
  private queuedPass: Promise<void> | null = null;
  private stopped = false;
  private halted = false;

  constructor(options: WorkflowOrchestratorOptions) {
    this.store = options.store;
    this.engine = options.engine;
    this.stateDir = options.stateDir;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private ctx(cwd: string, via: JobVia): WorkflowContext {
    return { cwd, via, stateDir: this.stateDir };
  }

  private stopping(): StructuredError {
    return jobError("RUNTIME_ERROR", "The runtime is stopping and starts no workflow work.");
  }

  /** Write the record whole, stamped now. */
  private put(run: WorkflowRunRecord): WorkflowRunRecord {
    run.updatedAt = this.now().toISOString();
    return this.store.putWorkflowRun(run);
  }

  // ── start and resume ────────────────────────────────────────────────────

  start(input: WorkflowStartInput): Promise<OrchestratorResult<{ run: WorkflowRunRecord }>> {
    return this.exclusive(async () => {
      if (this.stopped) return { ok: false as const, failure: this.stopping() };
      const cwd = resolve(input.cwd);
      const validated = await validateWorkflow(input.definition, input.inputs ?? {}, this.ctx(cwd, input.via));
      if (!validated.ok) return validated;
      // The contract's checks on the first steps, so a refusal their jobs would get starts no run.
      const contract = await validateSteps(validated.validated, this.ctx(cwd, input.via));
      if (!contract.ok) return contract;
      const { workflow, inputs } = validated.validated;
      const now = this.now();
      const at = now.toISOString();
      const run = this.store.putWorkflowRun({
        id: newWorkflowRunId(now),
        name: workflow.name,
        version: workflow.version,
        status: "running",
        definition: workflow as unknown as Record<string, unknown>,
        inputs,
        definitionHash: definitionHash(workflow),
        sourcePath: input.sourcePath ?? null,
        cwd,
        via: input.via,
        budgetUsd: workflow.budget?.usd ?? null,
        parallelism: Math.min(workflow.parallelism, this.engine.concurrency),
        steps: Object.fromEntries(workflow.steps.map((step) => [step.id, { status: "pending" as const }])),
        createdAt: at,
        updatedAt: at,
      });
      this.kick();
      return { ok: true as const, run };
    });
  }

  resume(input: WorkflowResumeInput): Promise<OrchestratorResult<{ run: WorkflowRunRecord; resumed: boolean; reused: string[] }>> {
    return this.exclusive(async () => {
      if (this.stopped) return { ok: false as const, failure: this.stopping() };
      const found = this.findRun(input);
      if (!found.ok) return found;
      const previous = found.run;
      if (previous.status === "completed" || previous.status === "running" || previous.status === "waiting_approval") {
        return { ok: true as const, run: previous, resumed: false, reused: [] };
      }
      if (previous.status === "rejected") {
        return {
          ok: false as const,
          failure: workflowError(
            "WORKFLOW_NOT_RESUMABLE",
            `Workflow run ${previous.id} was rejected, so it is not resumed.`,
            "Run the workflow again to start a new run.",
            { runId: previous.id, status: previous.status },
          ),
        };
      }
      // Resumed under the stricter of the two callers: an agent resuming a run started at the CLI continues it with an agent's limits, and a CLI resume never loosens a run an agent touched.
      const via: JobVia = previous.via === "mcp" || input.via === "mcp" ? "mcp" : "cli";
      const validated = await validateWorkflow(input.definition, input.inputs ?? {}, this.ctx(previous.cwd, via));
      if (!validated.ok) return validated;
      const planned = await this.resumePlan(previous, validated.validated.workflow, validated.validated.inputs);
      if (!planned.ok) return planned;
      const { workflow, inputs } = validated.validated;
      const reopened: WorkflowRunRecord = { ...previous };
      delete reopened.error;
      delete reopened.receipt;
      delete reopened.finishedAt;
      const run = this.put({
        ...reopened,
        via,
        name: workflow.name,
        status: "running",
        definition: workflow as unknown as Record<string, unknown>,
        inputs,
        definitionHash: definitionHash(workflow),
        sourcePath: input.sourcePath ?? previous.sourcePath,
        budgetUsd: workflow.budget?.usd ?? null,
        parallelism: Math.min(workflow.parallelism, this.engine.concurrency),
        steps: planned.steps,
      });
      this.kick();
      return { ok: true as const, run, resumed: true, reused: planned.reused };
    });
  }

  private findRun(input: WorkflowResumeInput): OrchestratorResult<{ run: WorkflowRunRecord }> {
    if (input.runId !== undefined) {
      const run = this.store.getWorkflowRun(input.runId);
      return run ? { ok: true, run } : { ok: false, failure: runNotFound(input.runId) };
    }
    const definition = input.definition as { name?: unknown } | null;
    const name = definition && typeof definition === "object" ? definition.name : undefined;
    const cwd = resolve(input.cwd);
    const runs = this.store
      .listWorkflowRuns()
      .filter((run) => run.name === name && run.cwd === cwd && (!input.sourcePath || !run.sourcePath || run.sourcePath === input.sourcePath));
    const run = runs.at(-1);
    if (run) return { ok: true, run };
    return {
      ok: false,
      failure: workflowError(
        "WORKFLOW_RUN_NOT_FOUND",
        `No earlier run of workflow ${JSON.stringify(name)} in ${cwd} to resume.`,
        "Run it without --resume to start a run, or name one with --run-id.",
        { name, cwd },
      ),
    };
  }

  /**
   * The step states a resumed run starts from, in plan order (see the
   * module comment), or the refusal of a step whose recorded outputs
   * changed. Reads only: nothing is written until the whole plan stands.
   */
  private async resumePlan(
    run: WorkflowRunRecord,
    workflow: NormalizedWorkflow,
    inputs: Record<string, unknown>,
  ): Promise<OrchestratorResult<{ steps: Record<string, WorkflowStepState>; reused: string[] }>> {
    const byId = new Map(workflow.steps.map((step) => [step.id, step]));
    const steps: Record<string, WorkflowStepState> = {};
    const reused: string[] = [];
    const readable: Record<string, StepState> = {};
    const rerun = new Set<string>();
    const cwd = resolve(run.cwd);
    // The same request reading the same file contents: a file changed in place leaves the request hash as it was.
    const unchanged = async (step: NormalizedStep, old: WorkflowStepState): Promise<boolean> => {
      const resolved = resolveParams(step, inputs, readable);
      if (!resolved.ok) return false;
      if (hashJobRequest(stepRequest(step, resolved.params, cwd, run.via)) !== old.requestHash) return false;
      return sameInputHashes(old.inputHashes, await inputHashesOf(step.operation, resolved.params, cwd));
    };
    const supersede = (old: WorkflowStepState | undefined, jobId: string): WorkflowStepState => ({
      status: "pending",
      supersededJobIds: [...(old?.supersededJobIds ?? []), jobId],
    });

    for (const id of planWorkflow(workflow).groups.flat()) {
      const step = byId.get(id)!;
      const old = run.steps[id];
      const upstreamRuns = step.dependsOn.some((dep) => rerun.has(dep));
      const fresh: WorkflowStepState = { status: "pending", ...(old?.supersededJobIds ? { supersededJobIds: old.supersededJobIds } : {}) };

      if (step.operation === APPROVAL_OPERATION) {
        if (old?.status === "completed" && old.approval?.decision === "approved" && !upstreamRuns) {
          steps[id] = old;
          readable[id] = { status: "completed" };
          reused.push(id);
        } else {
          steps[id] = fresh;
          rerun.add(id);
        }
        continue;
      }

      const job = old?.jobId ? this.store.getJob(old.jobId) : undefined;
      if (!old || !job) {
        steps[id] = fresh;
        rerun.add(id);
        continue;
      }
      if (job.state === "unknown_external_state") {
        // Never sent again: the provider may have it. The run stays failed.
        steps[id] = { ...old, status: "unknown" };
        continue;
      }
      if (old.status === "completed" && job.state === "completed") {
        if (!upstreamRuns && (await unchanged(step, old))) {
          for (const artifact of job.artifacts) {
            let sha256: string | undefined;
            try {
              sha256 = (await hashFile(artifact.path)).sha256;
            } catch {
              sha256 = undefined;
            }
            if (sha256 !== artifact.hash.value) {
              return {
                ok: false,
                failure: workflowError(
                  "WORKFLOW_OUTPUT_CHANGED",
                  `Step "${id}" completed, but its output ${artifact.path} ${sha256 === undefined ? "is gone" : "has changed since"}; resuming would run (and may pay for) it again, so nothing was resumed.`,
                  `Restore the file, or change step "${id}" (for example its output path) so that it runs as a new step.`,
                  { step: id, path: artifact.path, expectedSha256: artifact.hash.value, ...(sha256 ? { actualSha256: sha256 } : {}), jobId: job.id },
                ),
              };
            }
          }
          steps[id] = old;
          readable[id] = readableState(old, job)!;
          reused.push(id);
          continue;
        }
        steps[id] = supersede(old, job.id);
        rerun.add(id);
        continue;
      }
      if (job.state === "failed" || job.state === "cancelled") {
        // The same request on the same files is retried as the same job; a changed one runs as a new job.
        const kept: WorkflowStepState = { ...old, status: "pending" };
        delete kept.error;
        steps[id] = !upstreamRuns && (await unchanged(step, old)) ? kept : supersede(old, job.id);
        rerun.add(id);
        continue;
      }
      // A job still in flight keeps its step; the next pass reads it.
      steps[id] = { ...old };
    }
    return { ok: true, steps, reused };
  }

  // ── approval ────────────────────────────────────────────────────────────

  private waitingSteps(run: WorkflowRunRecord, step: string | undefined): OrchestratorResult<{ ids: string[] }> {
    if (step !== undefined && !Object.hasOwn(run.steps, step)) {
      return { ok: false, failure: workflowError("WORKFLOW_NOT_WAITING_APPROVAL", `Workflow run ${run.id} has no step "${step}".`, undefined, { runId: run.id, step }) };
    }
    const waiting = Object.entries(run.steps)
      .filter(([id, state]) => state.status === "waiting_approval" && (step === undefined || id === step))
      .map(([id]) => id);
    if (waiting.length > 0) return { ok: true, ids: waiting };
    const what = step === undefined ? `Workflow run ${run.id} (${run.status}) has no step waiting for approval.` : `Step "${step}" of workflow run ${run.id} is ${run.steps[step].status}, not waiting for approval.`;
    return {
      ok: false,
      failure: workflowError("WORKFLOW_NOT_WAITING_APPROVAL", what, `See where it stands with: vibe workflow inspect ${run.id}`, {
        runId: run.id,
        status: run.status,
        ...(step ? { step } : {}),
      }),
    };
  }

  approve(runId: string, options: { step?: string; via: JobVia }): Promise<OrchestratorResult<{ run: WorkflowRunRecord; steps: string[] }>> {
    return this.exclusive(async () => {
      // An approval an agent could give itself would be no control: only a person, through the CLI, approves.
      if (options.via !== "cli") {
        return {
          ok: false as const,
          failure: policyError(
            "APPROVAL_NOT_ALLOWED",
            `Workflow run ${runId} can be approved only by the user from the CLI, not via ${options.via}.`,
            `Ask the user to run: vibe workflow approve ${runId}${options.step ? ` --step ${options.step}` : ""}`,
            { runId, via: options.via },
          ),
        };
      }
      const run = this.store.getWorkflowRun(runId);
      if (!run) return { ok: false as const, failure: runNotFound(runId) };
      const waiting = this.waitingSteps(run, options.step);
      if (!waiting.ok) return waiting;
      const at = this.now().toISOString();
      for (const id of waiting.ids) {
        const state = run.steps[id];
        if (state.jobId) {
          const approved = await this.engine.approve(state.jobId, options.via);
          if (!approved.ok) return { ok: false as const, failure: approved.failure };
          run.steps[id] = stateFromJob(state, approved.job, id);
        } else {
          run.steps[id] = { ...state, status: "completed", approval: { decision: "approved", via: options.via, at } };
        }
      }
      if (run.status === "waiting_approval") run.status = "running";
      const written = this.put(run);
      this.kick();
      return { ok: true as const, run: written, steps: waiting.ids };
    });
  }

  reject(runId: string, options: { step?: string; via: JobVia; reason?: string }): Promise<OrchestratorResult<{ run: WorkflowRunRecord; steps: string[] }>> {
    return this.exclusive(async () => {
      const run = this.store.getWorkflowRun(runId);
      if (!run) return { ok: false as const, failure: runNotFound(runId) };
      const waiting = this.waitingSteps(run, options.step);
      if (!waiting.ok) return waiting;
      const at = this.now().toISOString();
      const why = options.reason?.trim();
      for (const id of waiting.ids) {
        const state = run.steps[id];
        if (state.jobId) {
          const rejected = await this.engine.reject(state.jobId, options.via, why);
          if (!rejected.ok) return { ok: false as const, failure: rejected.failure };
          run.steps[id] = stateFromJob(state, rejected.job, id);
        } else {
          run.steps[id] = {
            ...state,
            status: "rejected",
            approval: { decision: "rejected", via: options.via, at, ...(why ? { reason: why } : {}) },
            error: { code: "WORKFLOW_REJECTED", message: `Rejected via ${options.via}${why ? `: ${why}` : ""}.`, stepId: id },
          };
        }
      }
      run.error ??= this.rejectedError(waiting.ids[0], options.via, why);
      const written = this.put(run);
      this.kick();
      return { ok: true as const, run: written, steps: waiting.ids };
    });
  }

  private rejectedError(stepId: string, via: JobVia, why: string | undefined): WorkflowRunError {
    return {
      code: "WORKFLOW_REJECTED",
      message: `Step "${stepId}" was rejected via ${via}${why ? `: ${why}` : ""}; the steps after it were not run.`,
      stepId,
      data: { step: stepId, via, ...(why ? { reason: why } : {}) },
    };
  }

  // ── advancing ───────────────────────────────────────────────────────────

  advance(): Promise<void> {
    if (this.queuedPass) return this.queuedPass;
    const pass = this.exclusive(async () => {
      this.queuedPass = null;
      if (this.stopped) return;
      for (const run of this.store.listWorkflowRuns()) {
        if (isRunEnded(run.status)) continue;
        try {
          await this.advanceRun(run.id);
        } catch (error) {
          this.log(`workflow run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (this.halted) return;
      }
    });
    this.queuedPass = pass;
    return pass;
  }

  /** Advance soon; the engine calls this when a job changed. */
  private kick(): void {
    if (this.stopped) return;
    void this.advance();
  }

  async recover(): Promise<{ runs: string[] }> {
    const runs = this.store
      .listWorkflowRuns()
      .filter((run) => !isRunEnded(run.status))
      .map((run) => run.id);
    await this.advance();
    return { runs };
  }

  async drain(): Promise<void> {
    this.stopped = true;
    await this.exclusive(async () => undefined);
  }

  halt(): void {
    this.stopped = true;
    this.halted = true;
  }

  private async advanceRun(runId: string): Promise<void> {
    const run = this.store.getWorkflowRun(runId);
    if (!run || isRunEnded(run.status)) return;
    const before = JSON.stringify(run);
    const workflow = workflowOf(run);
    for (const step of workflow.steps) run.steps[step.id] ??= { status: "pending" };

    // 1. Each step with a job takes its status from it.
    const failedJobs = new Map<string, Job>();
    for (const step of workflow.steps) {
      const state = run.steps[step.id];
      if (!state.jobId || state.status === "not_run") continue;
      const job = this.store.getJob(state.jobId);
      if (!job) continue;
      // A resume put it back to pending: it is retried below, once it may start.
      if (state.status === "pending" && (job.state === "failed" || job.state === "cancelled")) continue;
      // A retry already refused (the policy's maximum attempts) is not asked for again.
      if (state.status === "failed" && job.state === "failed" && state.error?.data?.retryRefused !== undefined) continue;
      run.steps[step.id] = stateFromJob(state, job, step.id);
      if (job.state === "failed") failedJobs.set(step.id, job);
    }
    // A retryable failure is retried while its step allows it, unless something that is not retried already stops the run.
    const retrying = workflow.steps.filter((step) => failedJobs.has(step.id) && this.retries(step, failedJobs.get(step.id)!));
    const stays = workflow.steps.some((step) => ["failed", "unknown", "rejected"].includes(run.steps[step.id].status) && !retrying.includes(step));
    if (!run.error && !stays) {
      for (const step of retrying) {
        const retried = await this.engine.retry(failedJobs.get(step.id)!.id);
        if (this.halted) return;
        run.steps[step.id] = this.afterRetry(run, step.id, run.steps[step.id], retried);
      }
    }
    const rejectedStep = workflow.steps.find((step) => run.steps[step.id].status === "rejected");
    if (rejectedStep && !run.error) {
      const approval = run.steps[rejectedStep.id].approval;
      run.error = this.rejectedError(rejectedStep.id, approval?.via ?? run.via, approval?.reason);
    }

    // 2. Start what may start.
    const limit = Math.max(1, run.parallelism);
    let open = workflow.steps.filter((step) => {
      const state = run.steps[step.id];
      return Boolean(state.jobId) && (state.status === "running" || state.status === "waiting_approval");
    }).length;
    for (let progress = true; progress && !this.blocked(run) && !this.stopped; ) {
      progress = false;
      for (const step of workflow.steps) {
        if (this.blocked(run) || this.stopped) break;
        const state = run.steps[step.id];
        if (state.status !== "pending") continue;
        const deps = step.dependsOn.map((dep) => run.steps[dep]?.status);
        if (!deps.every((status) => status === "completed" || status === "skipped")) continue;
        const readable = this.readable(run);
        if ([...inputSteps(step)].some((dep) => run.steps[dep]?.status === "skipped") || (step.when && !evaluateWhen(step.when, run.inputs, readable))) {
          run.steps[step.id] = { ...state, status: "skipped" };
          progress = true;
          continue;
        }
        if (step.operation === APPROVAL_OPERATION) {
          run.steps[step.id] = state.approval?.decision === "approved" ? { ...state, status: "completed" } : { ...state, status: "waiting_approval" };
          progress = true;
          continue;
        }
        if (open >= limit) continue;
        const started = await this.startStep(run, step, readable);
        if (this.halted) return;
        run.steps[step.id] = started;
        if (started.jobId && (started.status === "running" || started.status === "waiting_approval")) open += 1;
        progress = true;
      }
    }

    // 3. Wait, or end.
    const statuses = workflow.steps.map((step) => run.steps[step.id].status);
    const running = statuses.includes("running");
    const waiting = workflow.steps.filter((step) => run.steps[step.id].status === "waiting_approval");
    if (running) {
      run.status = "running";
    } else if (waiting.length > 0 && !this.blocked(run) && !this.stopped) {
      run.status = "waiting_approval";
    } else if (!this.stopped) {
      await this.finish(run, waiting.map((step) => step.id));
      if (this.halted) return;
    }
    if (JSON.stringify(run) !== before) this.put(run);
  }

  /** True when nothing new may start: a step failed or is unknown, the budget stopped the run, or a step was rejected. */
  private blocked(run: WorkflowRunRecord): boolean {
    if (run.error) return true;
    return Object.values(run.steps).some((state) => state.status === "failed" || state.status === "unknown" || state.status === "rejected");
  }

  /** A step with an outcome contract is not retried here: its job's improvement loop already made the attempts the contract allows. */
  private retries(step: NormalizedStep, job: Job): boolean {
    return step.outcome === undefined && step.retry !== null && job.state === "failed" && job.attempts < step.retry.maxAttempts && retryable(job.error);
  }

  /** The step's state after a retry (of its policy, or of a resume) was asked for. */
  private afterRetry(run: WorkflowRunRecord, stepId: string, state: WorkflowStepState, retried: EngineResult<{ job: Job }>): WorkflowStepState {
    if (retried.ok) return stateFromJob(state, retried.job, stepId);
    const failure = retried.failure;
    if (failure.code === "BUDGET_EXCEEDED") {
      run.error = budgetStopError(failure, stepId, run);
      return { ...state, status: "not_run", error: run.error };
    }
    const cause = state.error ?? errorOfFailure(failure, stepId);
    return { ...state, status: "failed", error: { ...cause, data: { ...(cause.data ?? {}), retryRefused: { code: failure.code, message: failure.error } } } };
  }

  /** What later steps can read of every finished step of the run. */
  private readable(run: WorkflowRunRecord): Record<string, StepState> {
    const readable: Record<string, StepState> = {};
    for (const [id, state] of Object.entries(run.steps)) {
      const found = readableState(state, state.jobId ? this.store.getJob(state.jobId) : undefined);
      if (found) readable[id] = found;
    }
    return readable;
  }

  /** Submit a ready step (or retry the job a resume kept for it) and return its new state. */
  private async startStep(run: WorkflowRunRecord, step: NormalizedStep, readable: Record<string, StepState>): Promise<WorkflowStepState> {
    const state = run.steps[step.id];
    if (state.jobId) {
      const retried = await this.engine.retry(state.jobId);
      return this.afterRetry(run, step.id, { ...state, status: "failed" }, retried);
    }
    const fail = (failure: StructuredError): WorkflowStepState => ({ ...state, status: "failed", error: errorOfFailure(failure, step.id) });
    const resolved = resolveParams(step, run.inputs, readable);
    if (!resolved.ok) return fail(resolved.failure);
    const params = resolved.params;
    const descriptor = getCapability(step.operation);
    const ctx = this.ctx(run.cwd, run.via);
    for (const [name, value] of Object.entries(params)) {
      if (!descriptor?.parameters.properties[name]?.file || typeof value !== "string" || insideAllowedRoots(value, ctx)) continue;
      return fail(
        workflowError(
          "WORKFLOW_PATH_OUTSIDE_ROOT",
          `Parameter "${name}" of step "${step.id}" points outside the allowed roots: ${JSON.stringify(value)}.`,
          "Use a path inside the working directory.",
          { step: step.id, parameter: name },
        ),
      );
    }
    const cwd = resolve(run.cwd);
    const requestHash = hashJobRequest(stepRequest(step, params, cwd, run.via));
    const inputHashes = await inputHashesOf(step.operation, params, cwd);
    if (this.halted) return state;
    const submitted = await this.engine.submit({
      operation: step.operation,
      params,
      cwd,
      via: run.via,
      idempotencyKey: stepIdempotencyKey(run.id, step.id, requestHash, state.supersededJobIds?.length ?? 0),
      workflow: { runId: run.id, stepId: step.id, budgetUsd: run.budgetUsd },
      ...(step.outcome !== undefined ? { outcome: step.outcome } : {}),
    });
    if (submitted.ok) return stateFromJob({ ...state, requestHash, inputHashes }, submitted.job, step.id);
    if (submitted.failure.code === "BUDGET_EXCEEDED") {
      run.error = budgetStopError(submitted.failure, step.id, run);
      return { ...state, status: "not_run", error: run.error };
    }
    return fail(submitted.failure);
  }

  /**
   * End a run nothing moves any more: steps still waiting for approval are
   * withdrawn (a held job is rejected, releasing its reservation), every
   * step that did not start is `not_run`, and the receipt is built.
   */
  private async finish(run: WorkflowRunRecord, waiting: string[]): Promise<void> {
    for (const id of waiting) {
      const state = run.steps[id];
      if (state.jobId) {
        const withdrawn = await this.engine.reject(state.jobId, run.via, "the workflow run ended before this step was approved");
        if (this.halted) return;
        if (!withdrawn.ok) this.log(`workflow run ${run.id}: could not withdraw job ${state.jobId}: ${withdrawn.failure.error}`);
      }
      run.steps[id] = { ...run.steps[id], status: "not_run" };
    }
    for (const state of Object.values(run.steps)) if (state.status === "pending") state.status = "not_run";

    const workflow = workflowOf(run);
    const code = run.error?.code as WorkflowErrorCode | undefined;
    let status: WorkflowEndStatus;
    if (code === "WORKFLOW_BUDGET_EXCEEDED") status = "budget_stopped";
    else if (code === "WORKFLOW_REJECTED") status = "rejected";
    else {
      const broken = workflow.steps.find((step) => ["failed", "unknown"].includes(run.steps[step.id].status));
      if (broken) {
        status = "failed";
        run.error = stepFailedError(run, broken.id);
      } else {
        status = "completed";
      }
    }
    const finishedAt = this.now();
    run.status = status;
    run.finishedAt = finishedAt.toISOString();
    run.receipt = buildWorkflowReceipt(run, status, this.store, finishedAt) as unknown as Record<string, unknown>;
  }
}

export function createWorkflowOrchestrator(options: WorkflowOrchestratorOptions): WorkflowOrchestrator {
  return new Orchestrator(options);
}
