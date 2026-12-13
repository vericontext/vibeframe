/**
 * The local runtime: the one process that writes a state directory.
 *
 * `startRuntime` takes the single-writer lock (a live holder is detected
 * by pinging its endpoint for the lock's nonce), opens the job store
 * writable (which migrates it), reconciles what a stopped runtime left in
 * flight, starts the loopback listener, publishes its port and token in
 * the lock, and ticks the engine on its interval. Jobs therefore run
 * whether or not the client that submitted them is still there.
 */

import { randomBytes } from "node:crypto";

import { jobError } from "../commands/output.js";
import { acquireRuntimeLock, type RuntimeLock } from "../jobs/lock.js";
import { resolveStateDir } from "../jobs/paths.js";
import { openJobStore, type JobStore, type JobVia } from "../jobs/store.js";
import { probeNonce } from "./client.js";
import { createJobEngine, type JobEngine, type JobEngineHooks, type JobEngineOptions, type RecoveryReport } from "./engine.js";
import type { PingResult, RuntimeMethod } from "./protocol.js";
import { startRuntimeServer, type HandlerResult, type RuntimeServer } from "./server.js";

export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface StartRuntimeOptions {
  stateDir?: string;
  concurrency?: number;
  /** How often the engine ticks: starts queued jobs and polls waiting ones. */
  pollIntervalMs?: number;
  openGenerator?: JobEngineOptions["openGenerator"];
  now?: () => Date;
  hooks?: JobEngineHooks;
  log?: (message: string) => void;
}

export interface RuntimeHandle {
  readonly stateDir: string;
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly nonce: string;
  readonly engine: JobEngine;
  readonly store: JobStore;
  readonly recovery: RecoveryReport;
  /** Graceful: stop intake, let in-flight work finish, close the store, release the lock. */
  stop(): Promise<void>;
  /** For tests: drop everything with no state change and keep the lock file, as a crash would. */
  abandon(): void;
}

const VIAS: readonly JobVia[] = ["cli", "mcp"];

function bad(message: string): HandlerResult {
  return { ok: false, error: jobError("RUNTIME_PROTOCOL_ERROR", message) };
}

function str(params: Record<string, unknown>, name: string): string | undefined {
  return typeof params[name] === "string" ? (params[name] as string) : undefined;
}

/** The runtime's request handler: checks each method's params and hands them to the engine. */
function handlerFor(engine: JobEngine, store: JobStore, nonce: string) {
  return async (method: RuntimeMethod, params: Record<string, unknown>): Promise<HandlerResult> => {
    switch (method) {
      case "ping": {
        const result: PingResult = { nonce, pid: process.pid, counts: store.countsByState() };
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
        const result = await engine.submit({ operation, params: body as Record<string, unknown>, cwd, via, ...(key ? { idempotencyKey: key as string } : {}) });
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
    }
  };
}

export async function startRuntime(options: StartRuntimeOptions = {}): Promise<RuntimeHandle> {
  const stateDir = resolveStateDir(options.stateDir);
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const log = options.log ?? (() => undefined);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("concurrency must be a positive integer");
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 1) throw new Error("pollIntervalMs must be a positive number");

  const lock: RuntimeLock = await acquireRuntimeLock(stateDir, { probe: probeNonce });
  let store: JobStore | undefined;
  let server: RuntimeServer | undefined;
  try {
    store = openJobStore(stateDir);
    const engine = createJobEngine({
      store,
      stateDir,
      concurrency,
      pollIntervalMs,
      openGenerator: options.openGenerator,
      now: options.now,
      hooks: options.hooks,
      log,
    });
    const recovery = await engine.recover();
    const token = randomBytes(32).toString("hex");
    server = await startRuntimeServer({ token, handle: handlerFor(engine, store, lock.nonce) });
    await lock.publishEndpoint({ port: server.port, token });

    let timer: NodeJS.Timeout | undefined;
    let running = true;
    const loop = () => {
      if (!running) return;
      engine.tick().catch((error: unknown) => log(`tick failed: ${error instanceof Error ? error.message : String(error)}`));
      timer = setTimeout(loop, pollIntervalMs);
      timer.unref();
    };
    // Jobs left queued start now; waiting ones are polled on the first interval.
    engine.schedule();
    timer = setTimeout(loop, pollIntervalMs);
    timer.unref();

    const openStore = store;
    const listener = server;
    return {
      stateDir,
      pid: process.pid,
      host: listener.host,
      port: listener.port,
      nonce: lock.nonce,
      engine,
      store: openStore,
      recovery,
      async stop() {
        if (!running) return;
        running = false;
        clearTimeout(timer);
        await listener.close();
        await engine.drain();
        openStore.close();
        await lock.release();
      },
      abandon() {
        running = false;
        clearTimeout(timer);
        engine.halt();
        listener.destroy();
        openStore.close();
        lock.forget();
      },
    };
  } catch (error) {
    server?.destroy();
    store?.close();
    await lock.release();
    throw error;
  }
}
