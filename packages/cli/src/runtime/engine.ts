/**
 * The job engine: runs durable jobs from the job store, one writer, bounded
 * concurrency.
 *
 * A request becomes a job only after the execution contract accepts it
 * (`prepareOperation`); an idempotency key with the same request returns
 * the job it already names. Queued jobs start oldest first while fewer than
 * `concurrency` jobs hold an active state.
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
 * Nothing here sleeps: the runtime calls `tick()` on its interval, and
 * tests call `tick()` and `idle()` themselves.
 */

import { constants } from "node:fs";
import { copyFile, lstat, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  isProviderError,
  priceRecord,
  recordUsage,
  withSingleAttempt,
  type VideoDownload,
  type VideoGenerator,
  type VideoJob,
  type VideoJobState,
  type VideoUsage,
} from "@vibeframe/ai-providers";

import { executeVideoGenerate, type VideoGenerateResult } from "../commands/ai-video.js";
import { openWorkspaceVideoGenerator } from "../commands/_shared/video-jobs.js";
import { failureFromError, jobError, notFoundError, providerFailure, type StructuredError } from "../commands/output.js";
import { mimeForExtension } from "../execution/artifacts.js";
import { getCapability } from "../execution/capabilities.js";
import type { ReceiptCost } from "../execution/contract.js";
import { buildReceipt, newExecutionId, prepareOperation, resolveFileParam, type Outcome } from "../execution/execute.js";
import { ARTIFACT_INTEGRITY_FAILED, ArtifactIntegrityError, putArtifact, sweepTemp, type ArtifactRef } from "../jobs/artifact-store.js";
import { ACTIVE_STATES, type JobState } from "../jobs/states.js";
import { hashJobRequest, type Job, type JobArtifact, type JobError, type JobPatch, type JobRequest, type JobStore, type JobVia } from "../jobs/store.js";
import { settleSubmittedTake } from "../takes/settle.js";
import { globalTakeStore, hashFile, listTakes, readTake, takeStoreFor, type Take } from "../takes/take.js";
import { ApiKeyError } from "../utils/api-key-error.js";
import { confinedTarget, confirmLanded } from "../utils/path-confine.js";

export const RUNTIME_INTERRUPTED = "RUNTIME_INTERRUPTED";
export const EXTERNAL_STATE_UNKNOWN = "EXTERNAL_STATE_UNKNOWN";
export const ARTIFACT_DOWNLOAD_FAILED = "ARTIFACT_DOWNLOAD_FAILED";
export const OUTPUT_DELIVERY_FAILED = "OUTPUT_DELIVERY_FAILED";
export const PROVIDER_JOB_FAILED = "PROVIDER_JOB_FAILED";

/**
 * Failures after the provider finished the job. `job retry` on one goes
 * back to `waiting_external` and collects again from the same external id;
 * it never submits again.
 */
const RECOLLECT_CODES: ReadonlySet<string> = new Set([ARTIFACT_INTEGRITY_FAILED, ARTIFACT_DOWNLOAD_FAILED, OUTPUT_DELIVERY_FAILED]);

/** Submit errors after which the provider may still have the request: it may run and bill it. */
const AMBIGUOUS_KINDS: ReadonlySet<string> = new Set(["timeout", "network", "provider"]);

/** The states a poll advances. */
const POLLED_STATES: readonly JobState[] = ["waiting_external", "cancel_requested", "collecting"];

export interface JobSubmitInput {
  operation: string;
  params?: Record<string, unknown>;
  /** Relative paths in params resolve against this directory. */
  cwd: string;
  via: JobVia;
  idempotencyKey?: string;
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
  readonly pollIntervalMs: number;
  submit(input: JobSubmitInput): Promise<EngineResult<{ job: Job; replay: boolean }>>;
  cancel(jobId: string): Promise<EngineResult<{ job: Job }>>;
  retry(jobId: string, options?: { acknowledgeUnknown?: boolean }): Promise<EngineResult<{ job: Job }>>;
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

function byAge(a: Job, b: Job): number {
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1;
}

class Engine implements JobEngine {
  readonly concurrency: number;
  readonly pollIntervalMs: number;
  private readonly store: JobStore;
  private readonly stateDir: string;
  private readonly openGenerator: (provider: string, cwd: string) => Promise<VideoGenerator>;
  private readonly now: () => Date;
  private readonly hooks: JobEngineHooks;
  private readonly log: (message: string) => void;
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
    this.pollIntervalMs = options.pollIntervalMs;
    this.openGenerator = options.openGenerator ?? openWorkspaceVideoGenerator;
    this.now = options.now ?? (() => new Date());
    this.hooks = options.hooks ?? {};
    this.log = options.log ?? (() => undefined);
  }

  // ── intake ──────────────────────────────────────────────────────────────

  async submit(input: JobSubmitInput): Promise<EngineResult<{ job: Job; replay: boolean }>> {
    if (this.stopped) return { ok: false, failure: jobError("RUNTIME_ERROR", "The runtime is stopping and takes no new jobs.") };
    const params = input.params ?? {};
    const request: JobRequest = { operation: input.operation, params, cwd: resolve(input.cwd), via: input.via };
    const requestHash = hashJobRequest(request);
    const key = input.idempotencyKey;
    if (key !== undefined) {
      const known = this.byKey(key, requestHash);
      if (known) return known;
    }

    const prepared = await prepareOperation({ operation: request.operation, params }, { cwd: request.cwd, via: request.via });
    if (!prepared.ok) return { ok: false, failure: prepared.failure };

    let provider = typeof params.provider === "string" ? params.provider : null;
    let model = typeof params.model === "string" ? params.model : null;
    let cost: ReceiptCost | null = null;
    if (prepared.mode === "async") {
      provider = prepared.plan.provider;
      model = prepared.plan.model;
      try {
        const usd = await prepared.plan.expectedCostUsd();
        if (usd !== undefined) cost = { usd, currency: "USD", basis: "estimate", verified: false };
      } catch (error) {
        return { ok: false, failure: failureFromError(error, `${request.operation} refused`) };
      }
    }

    // Another submit with the same key may have landed while this one was checked.
    if (key !== undefined) {
      const known = this.byKey(key, requestHash);
      if (known) return known;
    }
    const job = this.store.createJob({ request, provider, model, idempotencyKey: key ?? null, cost });
    this.schedule();
    return { ok: true, job, replay: false };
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
    const queued = this.store.listJobs({ state: "queued" }).filter((job) => !this.tasks.has(job.id)).sort(byAge);
    for (const job of queued) {
      if (active >= this.concurrency) break;
      const mode = getCapability(job.operation)?.executionMode;
      this.launch(job.id, () => (mode === "async" ? this.submitExternal(job) : this.runSync(job)));
      active += 1;
    }
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    this.schedule();
    for (const job of this.store.listJobs({ state: POLLED_STATES })) {
      if (this.tasks.has(job.id)) continue;
      this.launch(job.id, () => this.poll(job.id));
    }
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
        this.store.transition(jobId, "failed", { error: { code: "RUNTIME_ERROR", message: messageOf(error) } }, "the runtime failed while running the job");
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
    const { operation, params, cwd, via } = job.request;
    const prepared = await prepareOperation({ operation, params }, { cwd, via });
    this.check();
    if (!prepared.ok) {
      this.store.transition(id, "failed", { error: jobErrorOf(prepared.failure) }, "the request was refused when the job started");
      return;
    }
    if (prepared.mode !== "sync") {
      this.store.transition(id, "failed", { error: { code: "EXECUTION_FAILED", message: `${operation} is not a sync operation.` } }, "wrong execution mode");
      return;
    }
    const startedAt = this.now();
    let outcome: Outcome;
    try {
      outcome = await prepared.run();
    } catch (error) {
      this.check();
      this.store.transition(id, "failed", { error: jobErrorOf(failureFromError(error, `${operation} failed`)) }, "the operation failed");
      return;
    }
    this.check();
    const receipt = await buildReceipt(prepared.descriptor, prepared.params, outcome, startedAt, newExecutionId(startedAt), { jobId: id });
    this.check();
    const artifacts: JobArtifact[] = receipt.outputs.map((o) => ({ hash: o.hash, bytes: o.bytes, mimeType: o.mimeType, path: o.path }));
    const patch: JobPatch = {
      receipt,
      artifacts,
      cost: receipt.cost,
      provider: receipt.provider,
      model: receipt.model,
      ...(receipt.takeId ? { takeId: receipt.takeId } : {}),
    };
    if (receipt.status === "completed") {
      this.store.transition(id, "completed", patch, "the operation completed");
    } else {
      this.store.transition(id, "failed", { ...patch, error: receipt.error ?? { code: "EXECUTION_FAILED", message: `${operation} failed` } }, "the operation failed");
    }
  }

  // ── async operations: submit ────────────────────────────────────────────

  private async submitExternal(queued: Job): Promise<void> {
    const id = queued.id;
    // Persisted before the provider is called: a crash from here on is an unknown submit, never a resubmit.
    const job = this.store.transition(id, "submitting", {}, "submitting to the provider");
    const { operation, params, cwd, via } = job.request;
    const prepared = await prepareOperation({ operation, params }, { cwd, via });
    this.check();
    if (!prepared.ok) {
      this.store.transition(id, "failed", { error: jobErrorOf(prepared.failure) }, "the request was refused when the job started");
      return;
    }
    if (prepared.mode !== "async") {
      this.store.transition(id, "failed", { error: { code: "EXECUTION_FAILED", message: `${operation} is not an async operation.` } }, "wrong execution mode");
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
          take: plan.options.take ?? { via, command: via === "mcp" ? "job_submit" : "job submit", cwd },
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
      this.store.transition(id, "failed", { error: jobErrorOf(thrown.toStructured()) }, "no API key; nothing was sent");
      return;
    }
    const kind = result?.errorKind;
    if (thrown !== undefined || kind === undefined || AMBIGUOUS_KINDS.has(kind)) {
      this.store.transition(
        id,
        "unknown_external_state",
        { error: { ...mayHaveBilled(id, plan.provider, detail), ...(kind ? { kind } : {}) }, cost: unknownCost },
        "the submit's outcome is unknown",
      );
      return;
    }
    this.store.transition(
      id,
      "failed",
      { error: { code: providerFailure(detail, kind).code, message: detail, kind }, cost: { usd: 0, currency: "USD", basis: "none", verified: false } },
      "the provider refused the request",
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
    const done = this.store.transition(job.id, target, patch, reason);
    if (usage) recordUsage(usage);
    await this.settleTake(done, "failed", undefined, usage, message);
  }

  private async collect(job: Job, generator: VideoGenerator, state: VideoJobState): Promise<void> {
    const id = job.id;
    const handle = job.external!.handle!;
    const usage = this.newUsage(job, state);
    if (job.state !== "collecting") {
      const reason = job.state === "cancel_requested" ? "the provider finished before the cancel took effect" : "the provider reported completion";
      job = this.store.transition(id, "collecting", usage ? { usage } : {}, reason);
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
    const ctx = { cwd: job.request.cwd, via: job.request.via };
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
      const problem = await this.deliver(ref, params.output as string, ctx);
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
    const receipt = await buildReceipt(descriptor, params, outcome, startedAt, newExecutionId(this.now()), { jobId: id });
    this.check();
    const artifacts: JobArtifact[] = [{ ...stored, path: delivered }];
    if (receipt.status === "completed") {
      this.store.transition(id, "completed", { receipt, artifacts, cost: receipt.cost }, "the result was downloaded and verified");
    } else {
      this.store.transition(
        id,
        "failed",
        { receipt, artifacts, cost: receipt.cost, error: receipt.error ?? { code: "VALIDATION_FAILED", message: "The result failed validation." } },
        "the result failed validation",
      );
    }
  }

  /**
   * Copy a verified artifact to the requested output without replacing
   * anything; a string says why it could not. The output is checked again
   * here, before and after its directory is made: the job may finish long
   * after it was accepted, and the workspace may have changed since.
   */
  private async deliver(ref: ArtifactRef, raw: string, ctx: { cwd: string; via: JobVia }): Promise<string | undefined> {
    const checked = resolveFileParam("output", raw, ctx, "output");
    if ("failure" in checked) return `${checked.failure.error}`;
    const output = checked.path;
    try {
      await mkdir(dirname(output), { recursive: true });
      if (ctx.via !== "mcp") {
        await copyFile(ref.path, output, constants.COPYFILE_EXCL);
        return undefined;
      }
      let target: string;
      try {
        target = confinedTarget(output, ctx.cwd);
      } catch {
        return `${raw} now points outside the workspace (${ctx.cwd}); nothing was written there.`;
      }
      await copyFile(ref.path, target, constants.COPYFILE_EXCL);
      try {
        await confirmLanded(target, ctx.cwd);
      } catch {
        return `${raw} moved outside the workspace (${ctx.cwd}) while it was written; what was written was removed.`;
      }
      return undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        // A collect that was interrupted after the copy left these same bytes (in a real file, not a link).
        if (!(await lstat(output)).isSymbolicLink() && (await hashFile(output)).sha256 === ref.sha256) return undefined;
        return `${output} already exists with other content; it was not replaced.`;
      }
      return `Could not write ${output}: ${messageOf(error)}.`;
    }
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
        return { ok: true, job: this.store.transition(jobId, "cancelled", {}, "cancelled before it started") };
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
    const job = this.store.getJob(jobId);
    if (!job) return { ok: false, failure: this.notFound(jobId) };
    let retried: Job;
    if (job.state === "failed" && job.external?.handle && job.error && RECOLLECT_CODES.has(job.error.code)) {
      retried = this.store.transition(jobId, "waiting_external", { error: null, cancelError: null }, "retry");
    } else if (job.state === "failed" || job.state === "cancelled") {
      retried = this.requeue(jobId, "retry");
    } else if (job.state === "unknown_external_state") {
      if (!options.acknowledgeUnknown) {
        return {
          ok: false,
          failure: jobError(
            "RETRY_NEEDS_ACKNOWLEDGEMENT",
            `Job ${jobId} is in unknown_external_state: the provider may already have accepted and billed the first submit, so a retry can start (and bill) a second job.`,
            `Check the provider's dashboard first. To submit again anyway: vibe job retry ${jobId} --acknowledge-unknown`,
          ),
        };
      }
      retried = this.requeue(jobId, "acknowledged_retry");
    } else {
      return {
        ok: false,
        failure: jobError("JOB_NOT_RETRYABLE", `Job ${jobId} is ${job.state}; only failed, cancelled, or unknown_external_state jobs can be retried.`),
      };
    }
    this.schedule();
    return { ok: true, job: this.store.getJob(jobId) ?? retried };
  }

  private requeue(jobId: string, reason: "retry" | "acknowledged_retry"): Job {
    return this.store.transition(
      jobId,
      "queued",
      { error: null, cancelError: null, external: null, takeId: null, receipt: null, artifacts: [], usage: null },
      reason,
    );
  }

  private notFound(jobId: string): StructuredError {
    return { ...notFoundError(jobId), code: "JOB_NOT_FOUND", error: `No job ${jobId}.`, suggestion: "List jobs with: vibe job list" };
  }

  // ── recovery ────────────────────────────────────────────────────────────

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
