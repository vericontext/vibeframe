/**
 * HTTP and Server-Sent Events helpers for a VibeFrame runtime's execution
 * API, on the global `fetch` and Node built-ins only.
 *
 * Every request carries `Authorization: Bearer <token>`. A refusal comes
 * back as the API's error envelope (`{ schemaVersion, error: { code,
 * message, ... } }`) and is thrown as an `ApiError` with that code, so a
 * caller branches on `error.code`, never on wording.
 */

import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";

/** The job states after which nothing more happens to a job. */
export const TERMINAL_STATES = new Set(["completed", "failed", "cancelled"]);

/** How often the event stream may fail to connect in a row before following gives up. */
const MAX_RECONNECTS = 5;

/** A refusal from the runtime, or a failure to reach it, with a stable code. */
export class ApiError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = details.status;
    this.data = details.data;
  }
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** Wraps a failure that is not the stream's own (a handler's, or a frame that is not JSON), so it is not taken for a dropped connection. */
class NotTheStream {
  constructor(cause) {
    this.cause = cause;
  }
}

/** The `ApiError` for a non-2xx answer: the API's own code when the body is its error envelope. */
function errorOf(status, text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = body && typeof body === "object" ? body.error : undefined;
  if (error && typeof error.code === "string") {
    return new ApiError(error.code, typeof error.message === "string" ? error.message : `HTTP ${status}`, { status, data: error.data });
  }
  return new ApiError(`HTTP_${status}`, `The runtime answered HTTP ${status}: ${text.slice(0, 200)}`, { status });
}

/** One SSE block (the lines between blank lines) as `{ id, event, data }`; comments are dropped. */
function parseFrame(block) {
  const frame = {};
  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const at = line.indexOf(":");
    const field = at < 0 ? line : line.slice(0, at);
    const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
    if (field === "data") frame.data = frame.data === undefined ? value : `${frame.data}\n${value}`;
    else if (field === "id" || field === "event") frame[field] = value;
  }
  return frame;
}

/**
 * A client for one runtime. `url` is its base URL (for example
 * `http://127.0.0.1:8787`), `token` its API token.
 */
export function createApi({ url, token }) {
  let base;
  try {
    base = new URL(url);
  } catch {
    throw new ApiError("USAGE_ERROR", `The runtime URL is not a URL: ${url}`);
  }
  const root = base.href.replace(/\/+$/, "");
  const endpoint = (path) => `${root}${path}`;
  const authorization = (bearer) => (bearer ? { authorization: `Bearer ${bearer}` } : {});

  async function send(method, path, init = {}) {
    try {
      return await fetch(endpoint(path), { method, ...init });
    } catch (error) {
      const why = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
      throw new ApiError("RUNTIME_UNREACHABLE", `Could not reach the runtime at ${base.origin} (${why}).`);
    }
  }

  /** A JSON request; resolves with the parsed body of a 2xx answer. */
  async function request(method, path, options = {}) {
    const headers = { accept: "application/json", ...authorization(options.bearer ?? token) };
    let body;
    if (options.bytes !== undefined) {
      body = options.bytes;
      headers["content-type"] = options.contentType ?? "application/octet-stream";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["content-type"] = "application/json";
    }
    const res = await send(method, path, { headers, body });
    const text = await res.text();
    if (!res.ok) throw errorOf(res.status, text);
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError("UNEXPECTED_RESPONSE", `${method} ${path} answered ${res.status} with a body that is not JSON.`);
    }
  }

  /**
   * Download an artifact by its sha256 into `file` (never replacing an
   * existing file), hashing the bytes as they arrive. A body whose hash is
   * not `sha256` is removed and refused.
   */
  async function download(sha256, file) {
    const res = await send("GET", `/v1/artifacts/${sha256}`, { headers: authorization(token) });
    if (!res.ok) throw errorOf(res.status, await res.text());
    let handle;
    try {
      handle = await open(file, "wx");
    } catch (error) {
      throw new ApiError("OUTPUT_EXISTS", `Cannot write ${file}: ${error instanceof Error ? error.message : String(error)}.`);
    }
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of res.body) {
        hash.update(chunk);
        bytes += chunk.length;
        await handle.write(chunk);
      }
    } finally {
      await handle.close();
    }
    const actual = hash.digest("hex");
    if (actual !== sha256) {
      await unlink(file);
      throw new ApiError("ARTIFACT_HASH_MISMATCH", `The bytes downloaded for ${sha256} hash to ${actual}; the file was removed.`);
    }
    return { file, sha256: actual, bytes, mimeType: res.headers.get("content-type") ?? "application/octet-stream" };
  }

  /**
   * Follow a job's event stream until the job is terminal.
   *
   * `onEvent(event)` is awaited for each event in seq order. When the stream
   * ends before the job is terminal (the connection dropped, or `dropAfter`
   * returned true for an event), the job is read once and, if it is still
   * running, the stream is opened again with `Last-Event-ID` set to the last
   * seq seen, so no event is missed and none is delivered twice.
   * `onResume(seq)` is called before each such reconnect.
   */
  async function follow(jobId, options = {}) {
    const path = `/v1/jobs/${encodeURIComponent(jobId)}/events`;
    let last = options.after ?? 0;
    let terminal;
    let failures = 0;
    let dropped = false;
    for (;;) {
      const controller = new AbortController();
      const headers = { accept: "text/event-stream", ...authorization(token), ...(last > 0 ? { "last-event-id": String(last) } : {}) };
      let res;
      try {
        res = await fetch(endpoint(path), { headers, signal: controller.signal });
      } catch (error) {
        failures += 1;
        if (failures > MAX_RECONNECTS) {
          throw new ApiError("RUNTIME_UNREACHABLE", `The event stream of ${jobId} could not be reopened (${error instanceof Error ? error.message : String(error)}).`);
        }
        await delay(250 * failures);
        continue;
      }
      if (!res.ok) throw errorOf(res.status, await res.text());
      failures = 0;
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        reading: for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
          let at;
          while ((at = buffer.indexOf("\n\n")) >= 0) {
            const frame = parseFrame(buffer.slice(0, at));
            buffer = buffer.slice(at + 2);
            if (frame.data === undefined) continue;
            let event;
            try {
              event = JSON.parse(frame.data);
            } catch {
              throw new NotTheStream(new ApiError("UNEXPECTED_RESPONSE", `An event of ${jobId} is not JSON: ${frame.data.slice(0, 200)}`));
            }
            if (typeof event.seq !== "number" || event.seq <= last) continue;
            last = event.seq;
            if (TERMINAL_STATES.has(event.state)) terminal = event.state;
            if (options.onEvent) {
              try {
                await options.onEvent(event);
              } catch (cause) {
                throw new NotTheStream(cause);
              }
            }
            if (!dropped && !terminal && options.dropAfter && options.dropAfter(event)) {
              dropped = true;
              controller.abort();
              break reading;
            }
          }
        }
      } catch (error) {
        if (error instanceof NotTheStream) throw error.cause;
        // Otherwise an abort (ours) or a dropped connection: either ends this stream, and the job decides what follows.
      }
      if (terminal) return { state: terminal, lastSeq: last };
      const { job } = await request("GET", `/v1/jobs/${encodeURIComponent(jobId)}`);
      if (TERMINAL_STATES.has(job.state)) return { state: job.state, lastSeq: last };
      if (options.onResume) options.onResume(last);
    }
  }

  return { url: root, request, download, follow };
}
