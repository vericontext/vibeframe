/**
 * The client side of the runtime transport.
 *
 * It reads the runtime's lock (read-only) for the port and token, connects
 * to 127.0.0.1 with a short timeout, sends one request, and reads one
 * answer. No lock, a lock whose process is gone, a runtime that has not
 * published its endpoint yet, or nothing listening is `RUNTIME_NOT_RUNNING`
 * with the command that starts one. The client never opens the job store
 * for writing: only the runtime writes it.
 */

import { connect } from "node:net";

import { jobError, type StructuredError } from "../commands/output.js";
import { pidAlive, readRuntimeLock, type RuntimeLockHolder } from "../jobs/lock.js";
import { resolveStateDir } from "../jobs/paths.js";
import { createLineReader, encodeLine, type PingResult, type RuntimeMethod, type RuntimeResponse } from "./protocol.js";
import { LOOPBACK_HOST } from "./server.js";

const CONNECT_TIMEOUT_MS = 2_000;
const RESPONSE_TIMEOUT_MS = 60_000;

export type CallResult = { ok: true; result: unknown } | { ok: false; failure: StructuredError };

/** The command that starts a runtime on this state directory. */
export function runtimeStartHint(stateDir: string): string {
  return stateDir === resolveStateDir() ? "vibe runtime start" : `vibe runtime start --state-dir ${stateDir}`;
}

export function runtimeNotRunning(stateDir: string, why = "No runtime is running"): StructuredError {
  return jobError("RUNTIME_NOT_RUNNING", `${why} on ${stateDir}.`, `Start one with: ${runtimeStartHint(stateDir)}`);
}

class NotListening extends Error {}

let nextId = 1;

/** Send one request to an endpoint and read its one answer. Throws `NotListening` when nothing accepts the connection. */
function request(
  endpoint: { port: number; token: string },
  method: RuntimeMethod,
  params: Record<string, unknown>,
  timeouts: { connectMs: number; responseMs: number },
): Promise<RuntimeResponse> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const socket = connect({ host: LOOPBACK_HOST, port: endpoint.port });
    const reader = createLineReader();
    let connected = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };
    let timer = setTimeout(() => finish(() => reject(new NotListening("connect timed out"))), timeouts.connectMs);

    socket.on("connect", () => {
      connected = true;
      clearTimeout(timer);
      timer = setTimeout(
        () => finish(() => reject(new Error(`The runtime did not answer ${method} within ${timeouts.responseMs} ms`))),
        timeouts.responseMs,
      );
      socket.write(encodeLine({ id, token: endpoint.token, method, params }));
    });
    socket.on("data", (chunk: Buffer) => {
      const lines = reader.push(chunk);
      if (lines === "overflow") {
        finish(() => reject(new Error("The runtime's answer is too long")));
        return;
      }
      for (const line of lines) {
        let response: RuntimeResponse;
        try {
          response = JSON.parse(line) as RuntimeResponse;
        } catch {
          finish(() => reject(new Error("The runtime's answer is not valid JSON")));
          return;
        }
        if (response.id === id || response.id === null) {
          finish(() => resolve(response));
          return;
        }
      }
    });
    socket.on("error", (error) => finish(() => reject(connected ? error : new NotListening(error.message))));
    socket.on("close", () => finish(() => reject(connected ? new Error("The runtime closed the connection") : new NotListening("closed"))));
  });
}

/**
 * Ping a lock holder's endpoint and return the nonce it answers with: the
 * lock's liveness probe. Null when it has no endpoint or does not answer.
 */
export async function pingHolder(holder: RuntimeLockHolder, timeoutMs = CONNECT_TIMEOUT_MS): Promise<PingResult | null> {
  if (holder.port === undefined || holder.token === undefined) return null;
  try {
    const response = await request({ port: holder.port, token: holder.token }, "ping", {}, { connectMs: timeoutMs, responseMs: timeoutMs });
    return response.ok ? (response.result as PingResult) : null;
  } catch {
    return null;
  }
}

/** The lock probe: the nonce the holder's endpoint answers with. */
export async function probeNonce(holder: RuntimeLockHolder): Promise<string | null> {
  return (await pingHolder(holder))?.nonce ?? null;
}

/** Call one method on the runtime that holds `stateDir`. */
export async function callRuntime(
  stateDir: string,
  method: RuntimeMethod,
  params: Record<string, unknown> = {},
  options: { connectTimeoutMs?: number; responseTimeoutMs?: number } = {},
): Promise<CallResult> {
  const holder = await readRuntimeLock(stateDir);
  if (!holder || !pidAlive(holder.pid)) return { ok: false, failure: runtimeNotRunning(stateDir) };
  if (holder.port === undefined || holder.token === undefined) {
    return { ok: false, failure: runtimeNotRunning(stateDir, `The runtime (pid ${holder.pid}) is still starting`) };
  }
  let response: RuntimeResponse;
  try {
    response = await request({ port: holder.port, token: holder.token }, method, params, {
      connectMs: options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      responseMs: options.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof NotListening) return { ok: false, failure: runtimeNotRunning(stateDir, `Nothing answers on the runtime's port ${holder.port}`) };
    return { ok: false, failure: jobError("RUNTIME_PROTOCOL_ERROR", error instanceof Error ? error.message : String(error)) };
  }
  return response.ok ? { ok: true, result: response.result } : { ok: false, failure: response.error };
}
