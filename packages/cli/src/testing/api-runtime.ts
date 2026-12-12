/**
 * Test helpers for the HTTP execution API: an in-process runtime on a
 * fresh state directory with its API on an ephemeral loopback port, and a
 * small client on `node:http` (not `fetch`, which the fake provider network
 * replaces) that can send raw bodies, read event streams and drop a
 * connection mid-response.
 *
 * Test-only: nothing in `src/index.ts` imports it, so it is not in the CLI
 * bundle.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ApiOptions } from "../api/config.js";
import { startRuntime, type RuntimeHandle, type StartRuntimeOptions } from "../runtime/runtime.js";

/** A token long enough for the API's minimum. */
export const TEST_API_TOKEN = "test-api-token-0123456789abcdef";
/** The test runtime's approval token: the only credential the approve route takes. */
export const TEST_API_APPROVAL_TOKEN = "test-approval-token-0123456789abcdef";

export interface ApiResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
  /** The parsed JSON body, or undefined when it is not JSON. */
  json: Record<string, unknown> | undefined;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  /** A JSON value (serialized), or raw bytes / text sent as they are. */
  body?: unknown;
  /** The bearer token; null sends no Authorization header. Default: the runtime's token. */
  token?: string | null;
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** One request on a fresh connection; resolves with the whole response. */
export function send(baseUrl: string, method: string, path: string, options: RequestOptions & { defaultToken?: string | null } = {}): Promise<ApiResponse> {
  const token = options.token === undefined ? options.defaultToken : options.token;
  const raw = options.body;
  const payload = raw === undefined ? undefined : Buffer.isBuffer(raw) ? raw : typeof raw === "string" ? Buffer.from(raw) : Buffer.from(JSON.stringify(raw));
  const headers: Record<string, string> = {
    ...(payload !== undefined && !Buffer.isBuffer(raw) && typeof raw !== "string" ? { "Content-Type": "application/json" } : {}),
    ...(payload !== undefined ? { "Content-Length": String(payload.length) } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, baseUrl), { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks);
        const text = body.toString("utf-8");
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json: parse(text) });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

export interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
}

/** Split an event-stream text into its frames (comments dropped). */
export function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split("\n\n")) {
    const frame: SseFrame = {};
    let any = false;
    for (const line of block.split("\n")) {
      if (line.startsWith(":") || line === "") continue;
      const at = line.indexOf(":");
      const field = at < 0 ? line : line.slice(0, at);
      const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
      if (field === "id" || field === "event" || field === "data") {
        frame[field] = value;
        any = true;
      }
    }
    if (any) frames.push(frame);
  }
  return frames;
}

export interface OpenStream {
  response: IncomingMessage;
  /** The complete frames received so far. */
  frames(): SseFrame[];
  /** Resolve once at least `count` frames arrived (or the stream ended). */
  waitFor(count: number): Promise<SseFrame[]>;
  /** Resolve with every frame once the server ends the stream. */
  ended(): Promise<SseFrame[]>;
  /** Drop the connection, as a client that went away. */
  destroy(): void;
}

/** Open an event stream; resolves once the response headers arrived. */
export function openStream(baseUrl: string, path: string, options: { token?: string | null; headers?: Record<string, string> } = {}): Promise<OpenStream> {
  const headers: Record<string, string> = { Accept: "text/event-stream", ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...options.headers };
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, baseUrl), { method: "GET", headers, agent: false }, (res) => {
      let text = "";
      let done = false;
      const waiters: Array<() => void> = [];
      const wake = () => {
        for (const waiter of waiters.splice(0)) waiter();
      };
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => {
        text += chunk;
        wake();
      });
      const finish = () => {
        done = true;
        wake();
      };
      res.on("end", finish);
      res.on("close", finish);
      res.on("error", finish);
      const complete = () => parseSse(text.slice(0, text.lastIndexOf("\n\n") + 2));
      const until = (ready: () => boolean) =>
        new Promise<SseFrame[]>((settle) => {
          const check = () => {
            if (ready() || done) settle(complete());
            else waiters.push(check);
          };
          check();
        });
      resolve({
        response: res,
        frames: complete,
        waitFor: (count) => until(() => complete().length >= count),
        ended: () => until(() => false),
        destroy: () => req.destroy(),
      });
    });
    req.on("error", (error) => reject(error));
    req.end();
  });
}

export interface ApiRuntime {
  root: string;
  stateDir: string;
  runtime: RuntimeHandle;
  url: string;
  token: string;
  /** The approval token; empty when authentication is off. */
  approvalToken: string;
  /** A request with the runtime's token unless `token` says otherwise. */
  request(method: string, path: string, options?: RequestOptions): Promise<ApiResponse>;
  stop(): Promise<void>;
}

/**
 * Start a runtime on a fresh state directory under a fresh temp root (its
 * real path, so paths compare equal on macOS) with the API on an ephemeral
 * port, `TEST_API_TOKEN` and `TEST_API_APPROVAL_TOKEN`.
 */
export async function startApiRuntime(
  options: Omit<StartRuntimeOptions, "stateDir" | "api"> & { api?: ApiOptions; prefix?: string; prepare?: (root: string, stateDir: string) => void } = {},
): Promise<ApiRuntime> {
  const { api, prefix, prepare, ...rest } = options;
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix ?? "vibe-api-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  prepare?.(root, stateDir);
  let runtime: RuntimeHandle;
  try {
    runtime = await startRuntime({ pollIntervalMs: 60_000, ...rest, stateDir, api: { token: TEST_API_TOKEN, approvalToken: TEST_API_APPROVAL_TOKEN, ...api } });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const token = runtime.api.token ?? "";
  let stopped = false;
  return {
    root,
    stateDir,
    runtime,
    url: runtime.api.url,
    token,
    approvalToken: runtime.api.approvalToken ?? "",
    request: (method, path, requestOptions = {}) => send(runtime.api.url, method, path, { ...requestOptions, defaultToken: token }),
    async stop() {
      if (stopped) return;
      stopped = true;
      await runtime.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
