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
 * With `runtime` set, the job executors (`submit`, `inspect`, `list`,
 * `events`, `cancel`, `retry`) talk to a runtime by its HTTP API URL
 * instead, read no state directory or lock file, and answer in the same
 * shapes, with the runtime's own state directory (from `GET /v1/health`),
 * `runtimeRunning: true` where a read reports it, and the `runtimeUrl`
 * they used.
 *
 * `submit` takes the caller's opaque context (`caller`) and `list` filters
 * by correlation id; over a URL both go to the API, locally to the same
 * engine and store inputs, so the two paths store and find the same jobs.
 *
 * The policy file is read here and written only by `executePolicySet`,
 * which the CLI calls and no MCP tool does: an agent can read the policy
 * and the budget but never set or loosen them.
 */

import { callApi, type RuntimeTarget } from "../api/client.js";
import { apiUrlOf } from "../api/config.js";
import { executorFailure, jobError, policyError, usageError, type ExecutorFailure } from "../commands/output.js";
import { callerContextProblem, type CallerContext } from "../execution/contract.js";
import type { OutcomeContract } from "../execution/outcome.js";
import type { RoutingRequest } from "../execution/routing.js";
import { runtimeLiveness } from "../jobs/lock.js";
import { policyPath, readRuntimeId, resolveStateDir } from "../jobs/paths.js";
import { JOB_STATES, isJobState, isTerminalState, type JobState } from "../jobs/states.js";
import { openJobStore, type Job, type JobEvent, type JobStore, type JobVia } from "../jobs/store.js";
import type { BudgetSnapshot } from "../policy/accounting.js";
import { loadPolicy, unknownCostMode, writePolicy, type ExecutionPolicy } from "../policy/policy.js";
import { staysInside } from "../utils/path-confine.js";
import { callRuntime, probeNonce, runtimeStartHint } from "./client.js";
import { detectLocalResources, resolveLocalConcurrency, type LocalResources } from "./local-resources.js";
import type { CapabilitiesResult } from "./protocol.js";
import { DEFAULT_CONCURRENCY } from "./runtime.js";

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

/**
 * Talk to a runtime by its HTTP API URL instead of through a state
 * directory. Relative paths in a job's params then resolve in the
 * runtime's job workspace, not in the caller's directory.
 */
export interface RuntimeTargetOption {
  runtime?: RuntimeTarget;
}

function inScope(job: Job, scope: WorkspaceScope): boolean {
  return scope.workspace === undefined || staysInside(job.request.cwd, scope.workspace);
}

const DEFAULT_WAIT_POLL_MS = 500;
/** The page size used to walk a remote runtime's job list (the API's maximum). */
const REMOTE_PAGE_LIMIT = 200;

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

// ── a runtime by URL ─────────────────────────────────────────────────────

/** What a runtime reached by URL says about itself. */
interface RemoteRuntime {
  stateDir: string;
  counts: Record<JobState, number>;
  runtimeUrl: string;
}

type Remote<T> = { ok: true; value: T } | { ok: false; failure: ExecutorFailure };

/** The runtime's state directory and job counts, from `GET /v1/health`. */
async function remoteRuntime(target: RuntimeTarget): Promise<Remote<RemoteRuntime>> {
  const called = await callApi(target, "GET", "/v1/health");
  if (!called.ok) return { ok: false, failure: executorFailure(called.failure) };
  const { stateDir, counts } = called.result as { stateDir?: unknown; counts?: unknown };
  if (typeof stateDir !== "string" || !counts || typeof counts !== "object") {
    return {
      ok: false,
      failure: executorFailure(jobError("RUNTIME_PROTOCOL_ERROR", `The runtime at ${target.url} answered GET /v1/health without its state directory and job counts.`)),
    };
  }
  return { ok: true, value: { stateDir, counts: counts as Record<JobState, number>, runtimeUrl: target.url } };
}

const jobPath = (id: string, action = ""): string => `/v1/jobs/${encodeURIComponent(id)}${action}`;

async function remoteJob(target: RuntimeTarget, id: string): Promise<Remote<Job>> {
  const called = await callApi(target, "GET", jobPath(id));
  if (!called.ok) return { ok: false, failure: executorFailure(called.failure) };
  return { ok: true, value: (called.result as { job: Job }).job };
}

/** Every job the runtime lists (in one state, with one correlation id, when given), walking every page. */
async function remoteJobs(target: RuntimeTarget, state?: string, correlationId?: string): Promise<Remote<Job[]>> {
  const jobs: Job[] = [];
  let cursor: string | undefined;
  do {
    const called = await callApi(target, "GET", "/v1/jobs", { query: { limit: REMOTE_PAGE_LIMIT, state, correlationId, cursor } });
    if (!called.ok) return { ok: false, failure: executorFailure(called.failure) };
    const page = called.result as { jobs: Job[]; nextCursor: string | null };
    jobs.push(...page.jobs);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { ok: true, value: jobs };
}

/** POST a job action on the runtime, refusing a job outside the caller's workspace first. */
async function remoteMutation(
  target: RuntimeTarget,
  id: string,
  action: "/cancel" | "/retry",
  body: Record<string, unknown>,
  scope: WorkspaceScope,
): Promise<JobMutationResult | ExecutorFailure> {
  const runtime = await remoteRuntime(target);
  if (!runtime.ok) return runtime.failure;
  const { stateDir, runtimeUrl } = runtime.value;
  if (scope.workspace !== undefined) {
    const found = await remoteJob(target, id);
    if (!found.ok) return found.failure;
    if (!inScope(found.value, scope)) return jobNotFound(id, stateDir);
  }
  const called = await callApi(target, "POST", jobPath(id, action), { body });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir, runtimeUrl };
}

async function submitRemote(target: RuntimeTarget, options: JobSubmitOptions): Promise<JobSubmitResult | ExecutorFailure> {
  const runtime = await remoteRuntime(target);
  if (!runtime.ok) return runtime.failure;
  const { stateDir, runtimeUrl } = runtime.value;
  const called = await callApi(target, "POST", "/v1/jobs", {
    body: {
      operation: options.operation,
      params: options.params ?? {},
      ...(options.caller !== undefined ? { caller: options.caller } : {}),
      ...(options.routing !== undefined ? { routing: options.routing } : {}),
      ...(options.outcome !== undefined ? { outcome: options.outcome } : {}),
    },
    ...(options.idempotencyKey !== undefined ? { headers: { "Idempotency-Key": options.idempotencyKey } } : {}),
  });
  if (!called.ok) return executorFailure(called.failure);
  const { job, replay } = called.result as { job: Job; replay: boolean };
  if (!options.wait) return { success: true, job, replay, stateDir, runtimeUrl };

  const pollMs = options.waitPollMs ?? DEFAULT_WAIT_POLL_MS;
  const deadline = options.waitTimeoutMs !== undefined ? Date.now() + options.waitTimeoutMs : Infinity;
  let latest = job;
  for (;;) {
    const read = await remoteJob(target, job.id);
    if (!read.ok) return read.failure;
    latest = read.value;
    if (isTerminalState(latest.state) || latest.state === "unknown_external_state") return { success: true, job: latest, replay, stateDir, runtimeUrl };
    if (Date.now() >= deadline) return { success: true, job: latest, replay, stateDir, waitTimedOut: true, runtimeUrl };
    await new Promise((done) => setTimeout(done, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

// ── submit ───────────────────────────────────────────────────────────────

export interface JobSubmitOptions extends StateDirOption, RuntimeTargetOption {
  operation: string;
  params?: Record<string, unknown>;
  /** Relative paths in params resolve against this directory (over `runtime`, the runtime's job workspace instead). */
  cwd: string;
  via: JobVia;
  idempotencyKey?: string;
  /**
   * The caller's opaque context, stored on the job verbatim and copied to
   * its events and receipt; its correlationId is what `list` filters by.
   */
  caller?: CallerContext;
  /**
   * How to choose the provider when the params name none (see
   * execution/routing.ts): kept on the job, decided at submit and dispatch,
   * and the basis of a budget-gated fallback to the next candidate.
   */
  routing?: RoutingRequest;
  /**
   * What the artifact must be, how many attempts may try to meet it and
   * what they may cost together (see execution/outcome.ts): checked by the
   * contract when the runtime takes the job (a malformed one refuses it),
   * kept on the job, and enforced by the engine's improvement loop.
   */
  outcome?: OutcomeContract;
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
  /** The API URL of the runtime, when it was reached by URL. */
  runtimeUrl?: string;
}

export async function executeJobSubmit(options: JobSubmitOptions): Promise<JobSubmitResult | ExecutorFailure> {
  // Refused the same way on both paths, before anything is sent.
  const problem = options.caller !== undefined ? callerContextProblem(options.caller) : undefined;
  if (problem) return executorFailure(usageError(problem.message, problem.suggestion));
  if (options.runtime) return submitRemote(options.runtime, options);
  const stateDir = resolveStateDir(options.stateDir);
  const called = await callRuntime(stateDir, "submit", {
    operation: options.operation,
    params: options.params ?? {},
    cwd: options.cwd,
    via: options.via,
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.caller !== undefined ? { caller: options.caller } : {}),
    ...(options.routing !== undefined ? { routing: options.routing } : {}),
    ...(options.outcome !== undefined ? { outcome: options.outcome } : {}),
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
  /** The API URL of the runtime, when it was reached by URL. */
  runtimeUrl?: string;
}

/** The read context of a runtime reached by URL: it answered, so it is running. */
function remoteContext(runtime: RemoteRuntime): JobReadContext {
  return { stateDir: runtime.stateDir, runtimeRunning: true, runtimeUrl: runtime.runtimeUrl };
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

export async function executeJobInspect(options: StateDirOption & WorkspaceScope & RuntimeTargetOption & { id: string }): Promise<JobInspectResult | ExecutorFailure> {
  if (options.runtime) {
    const runtime = await remoteRuntime(options.runtime);
    if (!runtime.ok) return runtime.failure;
    const found = await remoteJob(options.runtime, options.id);
    if (!found.ok) return found.failure;
    if (!inScope(found.value, options)) return jobNotFound(options.id, runtime.value.stateDir);
    return { success: true, job: found.value, ...remoteContext(runtime.value) };
  }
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

/** Which jobs `list` returns: one state, one correlation id (the job's effective one, compared as a plain string), or both. */
export interface JobListFilter {
  state?: string;
  correlationId?: string;
}

/** Whether a job passes a list filter. */
function passes(job: Job, filter: JobListFilter): boolean {
  return (!filter.state || job.state === filter.state) && (filter.correlationId === undefined || job.correlationId === filter.correlationId);
}

export async function executeJobList(options: StateDirOption & WorkspaceScope & RuntimeTargetOption & JobListFilter = {}): Promise<JobListResult | ExecutorFailure> {
  if (options.state !== undefined && !isJobState(options.state)) {
    return executorFailure(usageError(`Unknown job state "${options.state}". States: ${JOB_STATES.join(", ")}.`));
  }
  if (options.correlationId !== undefined && options.correlationId.length === 0) {
    return executorFailure(usageError("The correlation id to list by must not be empty."));
  }
  if (options.runtime) return listRemote(options.runtime, options);
  const stateDir = resolveStateDir(options.stateDir);
  const { jobs, counts } = readStore(stateDir, (store) => {
    if (options.workspace === undefined) {
      const filter = {
        ...(options.state ? { state: options.state as JobState } : {}),
        ...(options.correlationId !== undefined ? { correlationId: options.correlationId } : {}),
      };
      return { jobs: store.listJobs(filter), counts: store.countsByState() };
    }
    const visible = store.listJobs().filter((job) => inScope(job, options));
    const scoped = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
    for (const job of visible) scoped[job.state] += 1;
    return { jobs: visible.filter((job) => passes(job, options)), counts: scoped };
  });
  jobs.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return { success: true, jobs, counts, ...(await readContext(stateDir, jobs)) };
}

/** The list from a runtime reached by URL: every page, with the runtime's counts (or the caller's workspace's). */
async function listRemote(target: RuntimeTarget, options: WorkspaceScope & JobListFilter): Promise<JobListResult | ExecutorFailure> {
  const runtime = await remoteRuntime(target);
  if (!runtime.ok) return runtime.failure;
  const zero = () => Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
  let jobs: Job[];
  const counts = zero();
  if (options.workspace === undefined) {
    const listed = await remoteJobs(target, options.state, options.correlationId);
    if (!listed.ok) return listed.failure;
    jobs = listed.value;
    for (const state of JOB_STATES) counts[state] = runtime.value.counts[state] ?? 0;
  } else {
    const listed = await remoteJobs(target);
    if (!listed.ok) return listed.failure;
    const visible = listed.value.filter((job) => inScope(job, options));
    for (const job of visible) counts[job.state] += 1;
    jobs = visible.filter((job) => passes(job, options));
  }
  jobs.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  return { success: true, jobs, counts, ...remoteContext(runtime.value) };
}

export interface JobEventsResult extends JobReadContext {
  success: true;
  jobId: string;
  state: JobState;
  events: JobEvent[];
}

export async function executeJobEvents(
  options: StateDirOption & WorkspaceScope & RuntimeTargetOption & { id: string; after?: number },
): Promise<JobEventsResult | ExecutorFailure> {
  if (options.after !== undefined && (!Number.isInteger(options.after) || options.after < 0)) {
    return executorFailure(usageError("--after must be a non-negative integer sequence number."));
  }
  if (options.runtime) {
    const target = options.runtime;
    const runtime = await remoteRuntime(target);
    if (!runtime.ok) return runtime.failure;
    if (options.workspace !== undefined) {
      const found = await remoteJob(target, options.id);
      if (!found.ok) return found.failure;
      if (!inScope(found.value, options)) return jobNotFound(options.id, runtime.value.stateDir);
    }
    const called = await callApi(target, "GET", jobPath(options.id, "/events"), {
      query: { lastEventId: options.after },
      headers: { Accept: "application/json" },
    });
    if (!called.ok) return executorFailure(called.failure);
    const { jobId, state, events } = called.result as { jobId: string; state: JobState; events: JobEvent[] };
    return { success: true, jobId, state, events, ...remoteContext(runtime.value) };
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
  /** The API URL of the runtime, when it was reached by URL. */
  runtimeUrl?: string;
}

/** Refuse a mutation on a job outside the caller's workspace, as if it did not exist. */
function outOfScope(stateDir: string, id: string, scope: WorkspaceScope): ExecutorFailure | undefined {
  if (scope.workspace === undefined) return undefined;
  const job = readStore(stateDir, (store) => store.getJob(id));
  return job && inScope(job, scope) ? undefined : jobNotFound(id, stateDir);
}

export async function executeJobCancel(options: StateDirOption & WorkspaceScope & RuntimeTargetOption & { id: string }): Promise<JobMutationResult | ExecutorFailure> {
  if (options.runtime) return remoteMutation(options.runtime, options.id, "/cancel", {}, options);
  const stateDir = resolveStateDir(options.stateDir);
  const refused = outOfScope(stateDir, options.id, options);
  if (refused) return refused;
  const called = await callRuntime(stateDir, "cancel", { id: options.id });
  if (!called.ok) return executorFailure(called.failure);
  return { success: true, job: (called.result as { job: Job }).job, stateDir };
}

export async function executeJobRetry(
  options: StateDirOption & WorkspaceScope & RuntimeTargetOption & { id: string; acknowledgeUnknown?: boolean },
): Promise<JobMutationResult | ExecutorFailure> {
  if (options.runtime) return remoteMutation(options.runtime, options.id, "/retry", { acknowledgeUnknown: options.acknowledgeUnknown === true }, options);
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
  /** The state directory's runtime id, once a runtime has started on it (also while none is running). */
  runtimeId?: string;
  counts: Record<JobState, number>;
  /** How to start a runtime on this directory, when none is running. */
  startHint?: string;
  /**
   * What the machine can run locally, with the local concurrency limit: the
   * running runtime's own, else detected here with the limit a runtime
   * started with the default concurrency would derive. No secret is in it.
   */
  capabilities: LocalResources;
}

/** The running runtime's capabilities, or null when it cannot say (it stopped in between, or predates the method). */
async function runtimeCapabilities(stateDir: string): Promise<LocalResources | null> {
  const called = await callRuntime(stateDir, "capabilities");
  if (!called.ok) return null;
  const { capabilities } = called.result as Partial<CapabilitiesResult>;
  return capabilities && typeof capabilities === "object" ? capabilities : null;
}

export async function executeRuntimeStatus(options: StateDirOption = {}): Promise<RuntimeStatusResult> {
  const stateDir = resolveStateDir(options.stateDir);
  const liveness = await runtimeLiveness(stateDir, probeNonce);
  const counts = readStore(stateDir, (store) => store.countsByState());
  const runtimeId = readRuntimeId(stateDir);
  const capabilities =
    (liveness.running ? await runtimeCapabilities(stateDir) : null) ??
    (await detectLocalResources(stateDir, { localConcurrency: resolveLocalConcurrency(DEFAULT_CONCURRENCY) }));
  return {
    success: true,
    running: liveness.running,
    ...(liveness.pid !== undefined ? { pid: liveness.pid } : {}),
    ...(liveness.port !== undefined ? { port: liveness.port } : {}),
    ...(liveness.api !== undefined ? { apiUrl: apiUrlOf(liveness.api.host, liveness.api.port) } : {}),
    stateDir,
    ...(runtimeId !== undefined ? { runtimeId } : {}),
    counts,
    ...(liveness.running ? {} : { startHint: runtimeStartHint(stateDir) }),
    capabilities,
  };
}
