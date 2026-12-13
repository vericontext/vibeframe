/**
 * The local runtime: the one process that writes a state directory.
 *
 * `startRuntime` takes the single-writer lock (a live holder is detected
 * by pinging its endpoint for the lock's nonce), opens the job store
 * writable (which migrates it), reconciles what a stopped runtime left in
 * flight, starts the loopback listener, publishes its port and token in
 * the lock, and ticks the engine on its interval. Jobs therefore run
 * whether or not the client that submitted them is still there.
 *
 * Workflow runs live here too: the workflow orchestrator continues the runs
 * a stopped runtime left open after the engine's recovery, advances them on
 * each tick and whenever a job changes, and takes the `workflow_*` methods.
 *
 * Next to the loopback listener the runtime serves the HTTP execution API
 * (`api/server.ts`), on 127.0.0.1 and an ephemeral port by default, behind
 * a bearer token. Its configuration is checked before the lock is taken,
 * so a refused one (`ApiConfigError`) leaves nothing bound and no lock.
 *
 * Everything the runtime logs, and everything its API answers, passes
 * through one redactor (`utils/redact.ts`) that knows the provider keys in
 * the environment, the API token and the loopback token.
 *
 * Local jobs (FFmpeg work, local providers) are bounded by a second limit,
 * `localConcurrency`, derived from the machine by default
 * (`deriveLocalConcurrency`) and never above `concurrency`. The runtime
 * reports what its machine can run locally (`capabilities()`, the
 * `capabilities` protocol method and `GET /v1/runtime/capabilities`).
 */

import { randomBytes } from "node:crypto";

import { checkApiOptions, resolveApiConfig, type ApiOptions } from "../api/config.js";
import { startApiServer, type ApiServer } from "../api/server.js";
import { jobError } from "../commands/output.js";
import { callerContextProblem, type CallerContext } from "../execution/contract.js";
import { outcomeOfRequest } from "../execution/outcome.js";
import { parseRouting } from "../execution/routing.js";
import { acquireRuntimeLock, type RuntimeLock } from "../jobs/lock.js";
import { ensureRuntimeId, resolveStateDir } from "../jobs/paths.js";
import { openJobStore, type JobStore, type JobVia } from "../jobs/store.js";
import { collectSecrets, createRedactor } from "../utils/redact.js";
import { createWorkflowOrchestrator, type WorkflowOrchestrator } from "../workflow/orchestrator.js";
import { probeNonce } from "./client.js";
import { createJobEngine, type JobEngine, type JobEngineHooks, type JobEngineOptions, type RecoveryReport } from "./engine.js";
import { detectLocalResources, resolveLocalConcurrency, type LocalConcurrency, type LocalResources } from "./local-resources.js";
import type { CapabilitiesResult, PingResult, RuntimeMethod } from "./protocol.js";
import { startRuntimeServer, type HandlerResult, type RuntimeServer } from "./server.js";

export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface StartRuntimeOptions {
  stateDir?: string;
  concurrency?: number;
  /** How many local jobs run at once: a positive integer not above `concurrency`. Default: derived from the machine (`deriveLocalConcurrency`). */
  localConcurrency?: number;
  /** How often the engine ticks: starts queued jobs and polls waiting ones. */
  pollIntervalMs?: number;
  openGenerator?: JobEngineOptions["openGenerator"];
  now?: () => Date;
  hooks?: JobEngineHooks;
  log?: (message: string) => void;
  /** How the HTTP execution API binds and authenticates (see `api/config.ts`). Default: 127.0.0.1, an ephemeral port, a token. */
  api?: ApiOptions;
}

/** Where the HTTP execution API listens, and the token it requires (null when auth is off). */
export interface RuntimeApiHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly token: string | null;
  /** The file the token was read from or written to; null when it came from the environment or the options, or auth is off. */
  readonly tokenFile: string | null;
  /** The only token the approve route takes; null when auth is off. */
  readonly approvalToken: string | null;
  /** Its file, as `tokenFile`. */
  readonly approvalTokenFile: string | null;
}

export interface RuntimeHandle {
  readonly stateDir: string;
  /** The state directory's stable runtime id (`<stateDir>/runtime-id`): the same after a restart, different for another state directory. Not a credential. */
  readonly runtimeId: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly nonce: string;
  readonly engine: JobEngine;
  readonly store: JobStore;
  readonly recovery: RecoveryReport;
  readonly orchestrator: WorkflowOrchestrator;
  /** The workflow runs a stopped runtime left open, continued at start. */
  readonly workflowRecovery: { runs: string[] };
  readonly api: RuntimeApiHandle;
  /** The effective local concurrency limit and where it came from. */
  readonly localConcurrency: LocalConcurrency;
  /** What this machine can run locally: FFmpeg tools, CPU, memory, disk, local endpoints, and the local concurrency limit. */
  capabilities(): Promise<LocalResources>;
  /** Graceful: stop intake, let in-flight work finish, close the store, release the lock. */
  stop(): Promise<void>;
  /** For tests: drop everything with no state change and keep the lock file, as a crash would. */
  abandon(): void;
}

/** The origins the loopback protocol accepts; `http` jobs come only through the execution API. */
const VIAS: readonly JobVia[] = ["cli", "mcp"];

function bad(message: string): HandlerResult {
  return { ok: false, error: jobError("RUNTIME_PROTOCOL_ERROR", message) };
}

function str(params: Record<string, unknown>, name: string): string | undefined {
  return typeof params[name] === "string" ? (params[name] as string) : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The runtime's request handler: checks each method's params and hands them to the engine or the workflow orchestrator. */
function handlerFor(engine: JobEngine, store: JobStore, orchestrator: WorkflowOrchestrator, nonce: string, capabilities: () => Promise<LocalResources>) {
  return async (method: RuntimeMethod, params: Record<string, unknown>): Promise<HandlerResult> => {
    switch (method) {
      case "ping": {
        const result: PingResult = { nonce, pid: process.pid, counts: store.countsByState() };
        return { ok: true, result };
      }
      case "capabilities": {
        const result: CapabilitiesResult = { capabilities: await capabilities() };
        return { ok: true, result };
      }
      case "submit": {
        const operation = str(params, "operation");
        const cwd = str(params, "cwd");
        const via = str(params, "via") as JobVia | undefined;
        const key = params.idempotencyKey;
        const body = params.params ?? {};
        if (!operation || !cwd) return bad("submit needs operation and cwd.");
        if (!via || !VIAS.includes(via)) return bad('submit needs via "cli" or "mcp".');
        if (!body || typeof body !== "object" || Array.isArray(body)) return bad("submit params must be a JSON object.");
        if (key !== undefined && (typeof key !== "string" || key.length === 0)) return bad("idempotencyKey must be a non-empty string.");
        const caller = params.caller;
        const callerProblem = caller !== undefined ? callerContextProblem(caller) : undefined;
        if (callerProblem) return bad(callerProblem.message);
        // A malformed routing member is the caller's usage error, refused before the engine sees it.
        const routing = params.routing === undefined ? undefined : parseRouting(params.routing);
        if (routing && "failure" in routing) return { ok: false, error: routing.failure };
        // So is a malformed outcome contract; one for an unknown operation goes on, and the contract refuses the operation first.
        const outcome = outcomeOfRequest(params.outcome, operation);
        if ("failure" in outcome) return { ok: false, error: outcome.failure };
        const result = await engine.submit({
          operation,
          params: body as Record<string, unknown>,
          cwd,
          via,
          ...(key ? { idempotencyKey: key as string } : {}),
          ...(caller !== undefined ? { caller: { ...(caller as CallerContext) } } : {}),
          ...(routing ? { routing: routing.routing } : {}),
          ...(outcome.outcome !== undefined ? { outcome: outcome.outcome } : {}),
        });
        return result.ok ? { ok: true, result: { job: result.job, replay: result.replay } } : { ok: false, error: result.failure };
      }
      case "cancel": {
        const id = str(params, "id");
        if (!id) return bad("cancel needs a job id.");
        const result = await engine.cancel(id);
        return result.ok ? { ok: true, result: { job: result.job } } : { ok: false, error: result.failure };
      }
      case "retry": {
        const id = str(params, "id");
        if (!id) return bad("retry needs a job id.");
        const result = await engine.retry(id, { acknowledgeUnknown: params.acknowledgeUnknown === true });
        return result.ok ? { ok: true, result: { job: result.job } } : { ok: false, error: result.failure };
      }
      case "approve":
      case "reject": {
        const id = str(params, "id");
        const via = str(params, "via") as JobVia | undefined;
        const reason = params.reason;
        if (!id) return bad(`${method} needs a job id.`);
        if (!via || !VIAS.includes(via)) return bad(`${method} needs via "cli" or "mcp".`);
        if (reason !== undefined && typeof reason !== "string") return bad("reason must be a string.");
        const result = method === "approve" ? await engine.approve(id, via) : await engine.reject(id, via, reason as string | undefined);
        return result.ok ? { ok: true, result: { job: result.job } } : { ok: false, error: result.failure };
      }
      case "workflow_start":
      case "workflow_resume": {
        const cwd = str(params, "cwd");
        const via = str(params, "via") as JobVia | undefined;
        const { definition, sourcePath, runId } = params;
        const inputs = params.inputs ?? {};
        if (!cwd) return bad(`${method} needs cwd.`);
        if (!via || !VIAS.includes(via)) return bad(`${method} needs via "cli" or "mcp".`);
        // The client is untrusted: the orchestrator validates the definition again before anything runs.
        if (!isObject(definition)) return bad(`${method} needs the workflow definition as a JSON object.`);
        if (!isObject(inputs)) return bad("inputs must be a JSON object.");
        if (sourcePath !== undefined && sourcePath !== null && typeof sourcePath !== "string") return bad("sourcePath must be a string.");
        if (runId !== undefined && (method !== "workflow_resume" || typeof runId !== "string" || runId.length === 0)) {
          return bad("runId is a non-empty string, and only workflow_resume takes it.");
        }
        const input = { definition, inputs, cwd, via, ...(typeof sourcePath === "string" ? { sourcePath } : {}) };
        if (method === "workflow_start") {
          const started = await orchestrator.start(input);
          return started.ok ? { ok: true, result: { run: started.run } } : { ok: false, error: started.failure };
        }
        const resumed = await orchestrator.resume({ ...input, ...(typeof runId === "string" ? { runId } : {}) });
        return resumed.ok ? { ok: true, result: { run: resumed.run, resumed: resumed.resumed, reused: resumed.reused } } : { ok: false, error: resumed.failure };
      }
      case "workflow_approve":
      case "workflow_reject": {
        const runId = str(params, "runId");
        const via = str(params, "via") as JobVia | undefined;
        const { step, reason } = params;
        if (!runId) return bad(`${method} needs a workflow run id.`);
        if (!via || !VIAS.includes(via)) return bad(`${method} needs via "cli" or "mcp".`);
        if (step !== undefined && (typeof step !== "string" || step.length === 0)) return bad("step must be a non-empty string.");
        if (reason !== undefined && (typeof reason !== "string" || method !== "workflow_reject")) return bad("reason is a string, and only workflow_reject takes it.");
        const options = { via, ...(typeof step === "string" ? { step } : {}) };
        const result =
          method === "workflow_approve"
            ? await orchestrator.approve(runId, options)
            : await orchestrator.reject(runId, { ...options, ...(typeof reason === "string" ? { reason } : {}) });
        return result.ok ? { ok: true, result: { run: result.run, steps: result.steps } } : { ok: false, error: result.failure };
      }
    }
  };
}

export async function startRuntime(options: StartRuntimeOptions = {}): Promise<RuntimeHandle> {
  const stateDir = resolveStateDir(options.stateDir);
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sink = options.log ?? (() => undefined);
  // The tokens are added once they exist; the provider keys are read from the environment on each call.
  const tokens: string[] = [];
  const redact = createRedactor(() => collectSecrets(tokens));
  const log = (message: string) => sink(redact(message));
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1) throw new Error("pollIntervalMs must be a positive number");
  const localConcurrency = resolveLocalConcurrency(concurrency, options.localConcurrency);
  const capabilities = () => detectLocalResources(stateDir, { localConcurrency });
  // Throws ApiConfigError before anything binds or the lock is taken.
  const apiOptions = checkApiOptions(options.api);

  const lock: RuntimeLock = await acquireRuntimeLock(stateDir, { probe: probeNonce });
  let store: JobStore | undefined;
  let server: RuntimeServer | undefined;
  let api: ApiServer | undefined;
  let orchestrator: WorkflowOrchestrator | undefined;
  try {
    const runtimeId = ensureRuntimeId(stateDir);
    store = openJobStore(stateDir);
    const engine = createJobEngine({
      store,
      stateDir,
      concurrency,
      localConcurrency: localConcurrency.limit,
      pollIntervalMs,
      openGenerator: options.openGenerator,
      now: options.now,
      hooks: options.hooks,
      log,
      onJobChange: () => void orchestrator?.advance(),
      allowedRoots: apiOptions.allowedRoots,
      runtimeId,
    });
    const workflows = createWorkflowOrchestrator({ store, engine, stateDir, now: options.now, log });
    orchestrator = workflows;
    const recovery = await engine.recover();
    const workflowRecovery = await workflows.recover();
    const token = randomBytes(32).toString("hex");
    tokens.push(token);
    server = await startRuntimeServer({ token, handle: handlerFor(engine, store, workflows, lock.nonce, capabilities) });
    const apiConfig = resolveApiConfig(stateDir, apiOptions);
    if (apiConfig.token !== null) tokens.push(apiConfig.token);
    if (apiConfig.approvalToken !== null) tokens.push(apiConfig.approvalToken);
    api = await startApiServer(apiConfig, { engine, store, orchestrator: workflows, stateDir, runtimeId, capabilities, log, redact });
    await lock.publishEndpoint({ port: server.port, token, api: { host: api.host, port: api.port } });

    let timer: NodeJS.Timeout | undefined;
    let running = true;
    const loop = () => {
      if (!running) return;
      engine
        .tick()
        .then(() => workflows.advance())
        .catch((error: unknown) => log(`tick failed: ${error instanceof Error ? error.message : String(error)}`));
      timer = setTimeout(loop, pollIntervalMs);
      timer.unref();
    };
    // Jobs left queued start now; waiting ones are polled on the first interval.
    engine.schedule();
    timer = setTimeout(loop, pollIntervalMs);
    timer.unref();

    const openStore = store;
    const listener = server;
    const http = api;
    return {
      stateDir,
      runtimeId,
      pid: process.pid,
      host: listener.host,
      port: listener.port,
      nonce: lock.nonce,
      engine,
      store: openStore,
      recovery,
      orchestrator: workflows,
      workflowRecovery,
      api: {
        host: http.host,
        port: http.port,
        url: http.url,
        token: apiConfig.token,
        tokenFile: apiConfig.tokenFile,
        approvalToken: apiConfig.approvalToken,
        approvalTokenFile: apiConfig.approvalTokenFile,
      },
      localConcurrency,
      capabilities,
      async stop() {
        if (!running) return;
        running = false;
        clearTimeout(timer);
        await http.close();
        await listener.close();
        await workflows.drain();
        await engine.drain();
        openStore.close();
        await lock.release();
      },
      abandon() {
        running = false;
        clearTimeout(timer);
        workflows.halt();
        engine.halt();
        http.destroy();
        listener.destroy();
        openStore.close();
        lock.forget();
      },
    };
  } catch (error) {
    orchestrator?.halt();
    api?.destroy();
    server?.destroy();
    store?.close();
    await lock.release();
    throw error;
  }
}
