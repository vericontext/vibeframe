/**
 * The job and runtime executors behind `vibe job`, `vibe runtime status`,
 * and their MCP tools.
 *
 * Mutations (`submit`, `cancel`, `retry`, `approve`, `reject`) go to the
 * running runtime, the only writer of the job store. Reads (`inspect`,
 * `list`, `events`, `runtime status`, `budget show`) fold the journal
 * read-only, so they answer whether or not a runtime is running, and say
 * so when a job is not finished and nothing will advance it.
 *
 * The policy file is read here and written only by `executePolicySet`,
 * which the CLI calls and no MCP tool does: an agent can read the policy
 * and the budget but never set or loosen them.
 */

import { apiUrlOf } from "../api/config.js";
import { executorFailure, jobError, policyError, usageError, type ExecutorFailure } from "../commands/output.js";
import { runtimeLiveness } from "../jobs/lock.js";
import { policyPath, resolveStateDir } from "../jobs/paths.js";
import { JOB_STATES, isJobState, isTerminalState, type JobState } from "../jobs/states.js";
import { openJobStore, type Job, type JobEvent, type JobStore, type JobVia } from "../jobs/store.js";
import type { BudgetSnapshot } from "../policy/accounting.js";
import { loadPolicy, unknownCostMode, writePolicy, type ExecutionPolicy } from "../policy/policy.js";
import { staysInside } from "../utils/path-confine.js";
import { callRuntime, probeNonce, runtimeStartHint } from "./client.js";

/** Every executor takes the state directory: flag, else `VIBEFRAME_RUNTIME_DIR`, else the default. */
export interface StateDirOption {
  stateDir?: string;
}

/**
 * Limit an executor to the jobs submitted from one workspace. MCP tools set
 * it to the agent's workspace: a job submitted from anywhere else (another
 * project, or a CLI elsewhere) is reported as not found and cannot be
 * cancelled or retried from there.
 */
export interface WorkspaceScope {
  workspace?: string;
}

function inScope(job: Job, scope: WorkspaceScope): boolean {
  return scope.workspace === undefined || staysInside(job.request.cwd, scope.workspace);
}

const DEFAULT_WAIT_POLL_MS = 500;

/** Read the job store without writing it, and close it again. */
export function readStore<T>(stateDir: string, read: (store: JobStore) => T): T {
  const store = openJobStore(stateDir, { readOnly: true });
  try {
    return read(store);
  } finally {
    store.close();
  }
}

function notRunningNote(stateDir: string, jobs: Job[]): string | undefined {
  const open = jobs.filter((job) => !isTerminalState(job.state));
  if (open.length === 0) return undefined;
  const which = open.length === 1 ? `Job ${open[0].id} is ${open[0].state}` : `${open.length} jobs are not finished`;
  return `${which}, and the runtime is not running, so nothing advances ${open.length === 1 ? "it" : "them"}. Start it with: ${runtimeStartHint(stateDir)}`;
}

function jobNotFound(id: string, stateDir: string): ExecutorFailure {
  return executorFailure(jobError("JOB_NOT_FOUND", `No job ${id} in ${stateDir}.`, "List jobs with: vibe job list"));
}

// ── submit ───────────────────────────────────────────────────────────────

export interface JobSubmitOptions extends StateDirOption {
  operation: string;
  params?: Record<string, unknown>;
  /** Relative paths in params resolve against this directory. */
  cwd: string;
  via: JobVia;
  idempotencyKey?: string;
  /** Wait until the job reaches a terminal state (reading the store, not holding the runtime). */
  wait?: boolean;
  /** How long `wait` waits. Default: no limit. */
  waitTimeoutMs?: number;
  /** How often `wait` re-reads the store. Default 500 ms. */
  waitPollMs?: number;
}

export interface JobSubmitResult {
  success: true;
  job: Job;
  /** True when the idempotency key already named this job and nothing new was submitted. */
  replay: boolean;
  stateDir: string;
  /** Set when `wait` ran out of time before the job finished. */
  waitTimedOut?: boolean;
}

export async function executeJobSubmit(options: JobSubmitOptions): Promise<JobSubmitResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const called = await callRuntime(stateDir, "submit", {
    operation: options.operation,
    params: options.params ?? {},
    cwd: options.cwd,
    via: options.via,
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
  });
  if (!called.ok) return executorFailure(called.failure);
  const { job, replay } = called.result as { job: Job; replay: boolean };
  if (!options.wait) return { success: true, job, replay, stateDir };

  const pollMs = options.waitPollMs ?? DEFAULT_WAIT_POLL_MS;
  const deadline = options.waitTimeoutMs !== undefined ? Date.now() + options.waitTimeoutMs : Infinity;
  let latest = job;
  for (;;) {
    latest = readStore(stateDir, (store) => store.getJob(job.id)) ?? latest;
    if (isTerminalState(latest.state) || latest.state === "unknown_external_state") return { success: true, job: latest, replay, stateDir };
    if (Date.now() >= deadline) return { success: true, job: latest, replay, stateDir, waitTimedOut: true };
    await new Promise((done) => setTimeout(done, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

// ── reads ────────────────────────────────────────────────────────────────

export interface JobReadContext {
  stateDir: string;
  runtimeRunning: boolean;
  /** Set when a job here is not finished and no runtime is running. */
  note?: string;
}

/** Whether a runtime holds `stateDir`, and the note for `jobs` when none does. */
async function readContext(stateDir: string, jobs: Job[]): Promise<JobReadContext> {
  const runtimeRunning = (await runtimeLiveness(stateDir, probeNonce)).running;
  const note = runtimeRunning ? undefined : notRunningNote(stateDir, jobs);
  return { stateDir, runtimeRunning, ...(note ? { note } : {}) };
}

export interface JobInspectResult extends JobReadContext {
  success: true;
  job: Job;
}

export async function executeJobInspect(options: StateDirOption & WorkspaceScope & { id: string }): Promise<JobInspectResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const job = readStore(stateDir, (store) => store.getJob(options.id));
  if (!job || !inScope(job, options)) return jobNotFound(options.id, stateDir);
  return { success: true, job, ...(await readContext(stateDir, [job])) };
}

export interface JobListResult extends JobReadContext {
  success: true;
  jobs: Job[];
  counts: Record<JobState, number>;
}

export async function executeJobList(options: StateDirOption & WorkspaceScope & { state?: string } = {}): Promise<JobListResult | ExecutorFailure> {
  if (options.state !== undefined && !isJobState(options.state)) {
    return executorFailure(usageError(`Unknown job state "${options.state}". States: ${JOB_STATES.join(", ")}.`));
  }
  const stateDir = resolveStateDir(options.stateDir);
  const { jobs, counts } = readStore(stateDir, (store) => {
    if (options.workspace === undefined) {
      return { jobs: store.listJobs(options.state ? { state: options.state as JobState } : {}), counts: store.countsByState() };
    }
    const visible = store.listJobs().filter((job) => inScope(job, options));
    const scoped = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
    for (const job of visible) scoped[job.state] += 1;
    return { jobs: options.state ? visible.filter((job) => job.state === options.state) : visible, counts: scoped };
  });
  jobs.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return { success: true, jobs, counts, ...(await readContext(stateDir, jobs)) };
}

export interface JobEventsResult extends JobReadContext {
  success: true;
  jobId: string;
  state: JobState;
  events: JobEvent[];
}

export async function executeJobEvents(options: StateDirOption & WorkspaceScope & { id: string; after?: number }): Promise<JobEventsResult | ExecutorFailure> {
  if (options.after !== undefined && (!Number.isInteger(options.after) || options.after < 0)) {
    return executorFailure(usageError("--after must be a non-negative integer sequence number."));
  }
  const stateDir = resolveStateDir(options.stateDir);
  const { job, events } = readStore(stateDir, (store) => ({
    job: store.getJob(options.id),
    events: store.events(options.id, options.after !== undefined ? { after: options.after } : {}),
  }));
  if (!job || !inScope(job, options)) return jobNotFound(options.id, stateDir);
  return { success: true, jobId: job.id, state: job.state, events, ...(await readContext(stateDir, [job])) };
}

// ── cancel and retry ─────────────────────────────────────────────────────

export interface JobMutationResult {
  success: true;
  job: Job;
  stateDir: string;
}

/** Refuse a mutation on a job outside the caller's workspace, as if it did not exist. */
function outOfScope(stateDir: string, id: string, scope: WorkspaceScope): ExecutorFailure | undefined {
  if (scope.workspace === undefined) return undefined;
  const job = readStore(stateDir, (store) => store.getJob(id));
  return job && inScope(job, scope) ? undefined : jobNotFound(id, stateDir);
}

export async function executeJobCancel(options: StateDirOption & WorkspaceScope & { id: string }): Promise<JobMutationResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const refused = outOfScope(stateDir, options.id, options);
  if (refused) return refused;
  const called = await callRuntime(stateDir, "cancel", { id: options.id });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir };
}

export async function executeJobRetry(
  options: StateDirOption & WorkspaceScope & { id: string; acknowledgeUnknown?: boolean },
): Promise<JobMutationResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const refused = outOfScope(stateDir, options.id, options);
  if (refused) return refused;
  const called = await callRuntime(stateDir, "retry", { id: options.id, acknowledgeUnknown: options.acknowledgeUnknown === true });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir };
}

// ── approval ─────────────────────────────────────────────────────────────

export async function executeJobApprove(options: StateDirOption & WorkspaceScope & { id: string; via: JobVia }): Promise<JobMutationResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const refused = outOfScope(stateDir, options.id, options);
  if (refused) return refused;
  const called = await callRuntime(stateDir, "approve", { id: options.id, via: options.via });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir };
}

export async function executeJobReject(
  options: StateDirOption & WorkspaceScope & { id: string; via: JobVia; reason?: string },
): Promise<JobMutationResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const refused = outOfScope(stateDir, options.id, options);
  if (refused) return refused;
  const called = await callRuntime(stateDir, "reject", {
    id: options.id,
    via: options.via,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir };
}

// ── policy and budget ────────────────────────────────────────────────────

export interface PolicyShowResult {
  success: true;
  stateDir: string;
  /** Where the policy is read from. */
  path: string;
  /** False when no policy file exists: nothing is restricted. */
  configured: boolean;
  policy: ExecutionPolicy | null;
  /** The defaults the runtime applies to what the policy leaves unset; null when no policy is configured. */
  effective: { unknownCost: "allow" | "approve" | "deny" } | null;
}

/** Read the policy of the state directory. A file that cannot be read or is invalid is `POLICY_INVALID`. */
export function executePolicyShow(options: StateDirOption = {}): PolicyShowResult | ExecutorFailure {
  const stateDir = resolveStateDir(options.stateDir);
  const loaded = loadPolicy(stateDir);
  if (!loaded.ok) return executorFailure(loaded.failure);
  const policy = loaded.policy;
  return {
    success: true,
    stateDir,
    path: policyPath(stateDir),
    configured: policy !== null,
    policy,
    effective: policy ? { unknownCost: unknownCostMode(policy) } : null,
  };
}

export interface PolicySetResult {
  success: true;
  stateDir: string;
  path: string;
  policy: ExecutionPolicy;
}

/**
 * Replace the policy of the state directory (CLI only). `policy` is the
 * document, or its JSON text. An invalid document is refused with
 * `POLICY_INVALID` and nothing is written. The runtime reads the file at
 * each decision, so the change applies without a restart.
 */
export function executePolicySet(options: StateDirOption & { policy: unknown }): PolicySetResult | ExecutorFailure {
  const stateDir = resolveStateDir(options.stateDir);
  let doc = options.policy;
  if (typeof doc === "string") {
    try {
      doc = JSON.parse(doc) as unknown;
    } catch (error) {
      return executorFailure(
        policyError("POLICY_INVALID", `The policy is not valid JSON (${error instanceof Error ? error.message : String(error)}); nothing was written.`, "Run 'vibe schema policy.set' for the accepted fields.", {
          path: policyPath(stateDir),
        }),
      );
    }
  }
  const written = writePolicy(stateDir, doc);
  if (!written.ok) return executorFailure(written.failure);
  return { success: true, stateDir, path: written.path, policy: written.policy };
}

export interface BudgetShowResult {
  success: true;
  stateDir: string;
  /** Decimal-string USD; `limit` and `remaining` are null when the policy sets no spend limit. */
  budget: BudgetSnapshot;
  runtimeRunning: boolean;
}

/** Where the shared budget stands: the policy's limit and the ledger folded from the journal, read-only. */
export async function executeBudgetShow(options: StateDirOption = {}): Promise<BudgetShowResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const loaded = loadPolicy(stateDir);
  if (!loaded.ok) return executorFailure(loaded.failure);
  const budget = readStore(stateDir, (store) => store.budget(loaded.policy?.maxSpendUsd ?? null));
  const runtimeRunning = (await runtimeLiveness(stateDir, probeNonce)).running;
  return { success: true, stateDir, budget, runtimeRunning };
}

// ── runtime status ───────────────────────────────────────────────────────

export interface RuntimeStatusResult {
  success: true;
  running: boolean;
  pid?: number;
  port?: number;
  /** The base URL of the runtime's HTTP execution API, when its lock records one. */
  apiUrl?: string;
  stateDir: string;
  counts: Record<JobState, number>;
  /** How to start a runtime on this directory, when none is running. */
  startHint?: string;
}

export async function executeRuntimeStatus(options: StateDirOption = {}): Promise<RuntimeStatusResult> {
  const stateDir = resolveStateDir(options.stateDir);
  const liveness = await runtimeLiveness(stateDir, probeNonce);
  const counts = readStore(stateDir, (store) => store.countsByState());
  return {
    success: true,
    running: liveness.running,
    ...(liveness.pid !== undefined ? { pid: liveness.pid } : {}),
    ...(liveness.port !== undefined ? { port: liveness.port } : {}),
    ...(liveness.api !== undefined ? { apiUrl: apiUrlOf(liveness.api.host, liveness.api.port) } : {}),
    stateDir,
    counts,
    ...(liveness.running ? {} : { startHint: runtimeStartHint(stateDir) }),
  };
}
