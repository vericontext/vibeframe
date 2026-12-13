/**
 * The execution API's HTTP server (`node:http`, no framework).
 *
 * Each request goes through the same steps, in order, and any step can
 * answer it with a structured error before the next one runs:
 *
 * 1. requests a web page sends through the user's browser: any request
 *    carrying an `Origin` header is refused (403 `ORIGIN_NOT_ALLOWED`; the
 *    API serves programs, not pages, and answers no CORS preflight), and
 *    on a runtime without authentication a `Host` that is not a loopback
 *    name is refused (403 `HOST_NOT_ALLOWED`), which stops DNS rebinding;
 * 2. bearer authentication (`tokensEqual`), before routing, so a request
 *    without a token the runtime knows learns nothing, not even which
 *    paths exist (401);
 * 3. the route table: an unknown path is 404, a known path with another
 *    method 405;
 * 4. the route's credential: the approve route takes only the approval
 *    token (403 `APPROVAL_NOT_ALLOWED` for the API token, and for everyone
 *    when authentication is off), and the approval token opens no other
 *    route (401);
 * 5. the schema version the request states in the `VibeFrame-Schema-Version`
 *    header (400 `SCHEMA_VERSION_UNSUPPORTED` unless it is the contract's);
 * 6. the JSON body, at most `maxBodyBytes` (413), sent as
 *    `application/json` (415 `UNSUPPORTED_MEDIA_TYPE`, which also refuses
 *    the text/plain and form posts a page can send without a preflight),
 *    parsed as an object (400), and its own `schemaVersion` checked as the
 *    header was;
 * 7. the route's handler; one that throws is a 500 `RUNTIME_ERROR` and the
 *    server keeps serving.
 *
 * What is left of a request body is read and discarded, up to a bound,
 * before the answer goes out, so a client still sending gets the answer
 * rather than a reset connection; past the bound the connection is closed
 * after the answer. A client never hangs and a large body is never held.
 * Every response carries the schema version in a header, and every JSON
 * body in `schemaVersion`.
 *
 * Every JSON body, SSE frame and response header value passes through the
 * runtime's redactor (`deps.redact`), so a provider key or token that
 * reached a job's data or an error message is never sent. Artifact bytes
 * are streamed as they are.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { httpApiError, jobError, policyError, usageError, type StructuredError } from "../commands/output.js";
import { CONTRACT_VERSION } from "../execution/contract.js";
import type { JobStore } from "../jobs/store.js";
import type { JobEngine } from "../runtime/engine.js";
import type { LocalResources } from "../runtime/local-resources.js";
import { tokensEqual } from "../runtime/protocol.js";
import type { WorkflowOrchestrator } from "../workflow/orchestrator.js";
import { apiUrlOf, isLoopbackHost, type ApiConfig } from "./config.js";
import { errorBody, httpStatusOf } from "./errors.js";
import { routes as defaultRoutes, type HttpMethod, type Route, type RouteContext, type RouteResult } from "./routes.js";
import type { EventStream } from "./sse.js";

export const SCHEMA_VERSION_HEADER = "VibeFrame-Schema-Version";

/** How much of a refused or unread body is read and discarded before answering; past it the connection is closed. */
const DRAIN_LIMIT_BYTES = 16 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 5_000;
/** How long `close()` waits for open requests before it drops their connections. */
const CLOSE_GRACE_MS = 1_000;

export interface ApiDeps {
  engine: JobEngine;
  store: JobStore;
  orchestrator: WorkflowOrchestrator;
  stateDir: string;
  /** The runtime's stable id, reported by the health route. */
  runtimeId: string;
  /** What the runtime's machine can run locally, reported by the runtime capabilities route. */
  capabilities: () => Promise<LocalResources>;
  log?: (message: string) => void;
  /** Replaces known secrets in what the API sends (bodies, SSE frames, header values); never applied to artifact bytes. */
  redact?: (text: string) => string;
  /** The route table; the exported one unless a test swaps it. */
  routes?: readonly Route[];
}

export interface ApiServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  /** Stop accepting requests, end open event streams and idle connections, and wait for the listener to close. */
  close(): Promise<void>;
  /** Drop every connection at once, as a crash would. */
  destroy(): void;
}

interface CompiledRoute {
  route: Route;
  pattern: RegExp;
  names: string[];
}

function compile(route: Route): CompiledRoute {
  const names: string[] = [];
  const source = route.path
    .split("/")
    .map((segment) => {
      const param = /^\{(\w+)\}$/.exec(segment);
      if (!param) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      names.push(param[1]);
      return "([^/]+)";
    })
    .join("/");
  return { route, pattern: new RegExp(`^${source}$`), names };
}

type Match = { kind: "route"; route: Route; params: Record<string, string> } | { kind: "method"; allowed: HttpMethod[] } | { kind: "none" };

function matcher(table: readonly Route[]): (method: string, pathname: string) => Match {
  const compiled = table.map(compile);
  return (method, pathname) => {
    const allowed: HttpMethod[] = [];
    for (const entry of compiled) {
      const found = entry.pattern.exec(pathname);
      if (!found) continue;
      if (entry.route.method !== method) {
        allowed.push(entry.route.method);
        continue;
      }
      const params: Record<string, string> = {};
      try {
        entry.names.forEach((name, i) => {
          params[name] = decodeURIComponent(found[i + 1]);
        });
      } catch {
        return { kind: "none" };
      }
      return { kind: "route", route: entry.route, params };
    }
    return allowed.length > 0 ? { kind: "method", allowed: allowed.sort() } : { kind: "none" };
  };
}

class BodyTooLarge extends Error {}

/** Read the whole body, at most `limit` bytes; past that, stop reading and throw `BodyTooLarge`. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      outcome();
    };
    const onData = (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        req.pause();
        settle(() => reject(new BodyTooLarge()));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => settle(() => resolve(Buffer.concat(chunks)));
    const onError = (error: Error) => settle(() => reject(error));
    const onClose = () => settle(() => reject(new Error("The client closed the request before its body ended.")));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The host name of a `Host` header value: `[::1]:80` is `[::1]`, `localhost:80` is `localhost`. */
function hostnameOf(host: string): string {
  const value = host.trim();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end > 0 ? value.slice(0, end + 1) : value;
  }
  const colon = value.indexOf(":");
  return colon >= 0 && colon === value.lastIndexOf(":") ? value.slice(0, colon) : value;
}

/** The media type of a `Content-Type` header value, lower case, without parameters. */
function mediaTypeOf(value: string | undefined): string {
  return (value ?? "").split(";")[0].trim().toLowerCase();
}

function versionRefusal(requested: unknown): StructuredError {
  const shown = typeof requested === "string" ? requested : JSON.stringify(requested);
  return httpApiError(
    "SCHEMA_VERSION_UNSUPPORTED",
    `This runtime speaks schema version ${CONTRACT_VERSION}; the request asked for ${shown}. Nothing was run or stored.`,
    `Send ${SCHEMA_VERSION_HEADER}: ${CONTRACT_VERSION} (or schemaVersion "${CONTRACT_VERSION}"), or leave it out.`,
    { requested: shown, supported: [CONTRACT_VERSION] },
  );
}

/**
 * Read and discard what is left of a request body before it is answered:
 * Node closes a connection whose request body was not read, and a client
 * still sending it would see the connection reset instead of the answer.
 * A body declared larger than the bound is not read, and reading stops at
 * the bound or the timeout; the connection is then closed after the
 * answer.
 */
function settleBody(req: IncomingMessage): Promise<void> {
  if (req.complete || req.readableEnded || req.destroyed) return Promise.resolve();
  const declared = Number(headerOf(req, "content-length"));
  if (Number.isFinite(declared) && declared > DRAIN_LIMIT_BYTES) return Promise.resolve();
  return new Promise((resolve) => {
    let drained = 0;
    const done = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", done);
      req.off("close", done);
      req.off("error", done);
      resolve();
    };
    const onData = (chunk: Buffer) => {
      drained += chunk.length;
      if (drained > DRAIN_LIMIT_BYTES) {
        req.pause();
        done();
      }
    };
    const timer = setTimeout(done, DRAIN_TIMEOUT_MS);
    timer.unref();
    req.on("data", onData);
    req.once("end", done);
    req.once("close", done);
    req.once("error", done);
    req.resume();
  });
}

export async function startApiServer(config: ApiConfig, deps: ApiDeps): Promise<ApiServer> {
  const match = matcher(deps.routes ?? defaultRoutes);
  const log = deps.log ?? (() => undefined);
  const redact = deps.redact ?? ((text: string) => text);
  const redactHeaders = (headers: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, redact(value)]));
  const streams = new Set<EventStream>();
  const versionHeaders = { [SCHEMA_VERSION_HEADER]: CONTRACT_VERSION };

  /** Answer with a JSON body, after settling what is left of the request body. */
  const sendText = async (res: ServerResponse, status: number, raw: string, extra: Record<string, string>) => {
    await settleBody(res.req);
    if (res.headersSent || res.destroyed) return;
    const text = redact(raw);
    res.writeHead(
      status,
      redactHeaders({
        ...versionHeaders,
        ...extra,
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(text)),
        "Cache-Control": "no-store",
      }),
    );
    res.end(text);
  };
  const sendJson = (res: ServerResponse, status: number, payload: Record<string, unknown>) =>
    sendText(res, status, JSON.stringify({ schemaVersion: CONTRACT_VERSION, ...payload }), {});
  const sendError = (res: ServerResponse, error: StructuredError, status = httpStatusOf(error), extra: Record<string, string> = {}) =>
    sendText(res, status, JSON.stringify(errorBody(error)), extra);

  /** Which of the runtime's tokens the request carries: `open` when authentication is off, null for none it knows. */
  const credentialOf = (req: IncomingMessage): "open" | "api" | "approval" | null => {
    if (!config.auth || config.token === null) return "open";
    const header = headerOf(req, "authorization") ?? "";
    const bearer = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    if (bearer === null) return null;
    if (tokensEqual(bearer[1], config.token)) return "api";
    if (config.approvalToken !== null && tokensEqual(bearer[1], config.approvalToken)) return "approval";
    return null;
  };

  const unauthorized = (res: ServerResponse, message: string) =>
    sendError(
      res,
      jobError(
        "RUNTIME_UNAUTHORIZED",
        message,
        "Send Authorization: Bearer <token>, the token in the runtime's api-token file or VIBEFRAME_API_TOKEN.",
      ),
      401,
      { "WWW-Authenticate": 'Bearer realm="vibeframe"' },
    );

  const respond = async (res: ServerResponse, result: RouteResult) => {
    if ("error" in result) {
      await sendError(res, result.error);
      return;
    }
    if ("send" in result) {
      await result.send(res);
      return;
    }
    await sendJson(res, result.status, result.body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const origin = headerOf(req, "origin");
    if (origin !== undefined) {
      await sendError(
        res,
        httpApiError(
          "ORIGIN_NOT_ALLOWED",
          `The runtime refused a request from a web page (Origin ${origin}): a page in a browser could otherwise run jobs and spend on your provider keys.`,
          "Call the API from a program or a server, which sends no Origin header; a page can reach it only through one.",
          { origin },
        ),
      );
      return;
    }
    const host = headerOf(req, "host");
    if (!config.auth && host !== undefined && !isLoopbackHost(hostnameOf(host))) {
      await sendError(
        res,
        httpApiError(
          "HOST_NOT_ALLOWED",
          `The runtime runs without authentication and answers only loopback names, not Host ${host}: another name resolving here (DNS rebinding) could otherwise reach it from a web page.`,
          "Use http://127.0.0.1:<port> or http://localhost:<port>, or start the runtime with authentication on.",
          { host },
        ),
      );
      return;
    }
    const credential = credentialOf(req);
    if (credential === null) {
      await unauthorized(res, "The runtime refused the request: missing or wrong bearer token.");
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://runtime.invalid");
    } catch {
      await sendError(res, httpApiError("ROUTE_NOT_FOUND", "The request target is not a valid path."));
      return;
    }
    const found = match(req.method ?? "", url.pathname);
    if (found.kind === "none") {
      await sendError(res, httpApiError("ROUTE_NOT_FOUND", `No route ${url.pathname}.`, "See the OpenAPI document for the routes this runtime serves.", { path: url.pathname }));
      return;
    }
    if (found.kind === "method") {
      await sendError(
        res,
        httpApiError("ROUTE_NOT_FOUND", `${url.pathname} does not take ${req.method}.`, `Use ${found.allowed.join(" or ")}.`, { path: url.pathname, method: req.method, allowed: found.allowed }),
        405,
        { Allow: found.allowed.join(", ") },
      );
      return;
    }
    const { route, params } = found;
    if (route.auth === "approval" && credential !== "approval") {
      const open = credential === "open";
      await sendError(
        res,
        policyError(
          "APPROVAL_NOT_ALLOWED",
          open
            ? "Nothing approves over HTTP while the runtime runs without authentication: anything on this machine could approve its own spend."
            : "Approving takes the runtime's approval token, not its API token: whoever may submit work must not also clear its spend.",
          open
            ? "Approve with: vibe job approve <id>, or restart the runtime with authentication on and send its approval token."
            : "Send Authorization: Bearer <approval token>, from the runtime's api-approval-token file or VIBEFRAME_API_APPROVAL_TOKEN, or approve with: vibe job approve <id>",
          { route: route.path },
        ),
      );
      return;
    }
    if (route.auth !== "approval" && credential === "approval") {
      await unauthorized(res, "The approval token only approves jobs; every other route takes the runtime's API token.");
      return;
    }

    const stated = headerOf(req, SCHEMA_VERSION_HEADER.toLowerCase());
    if (stated !== undefined && stated.trim() !== CONTRACT_VERSION) {
      await sendError(res, versionRefusal(stated.trim()));
      return;
    }

    let body: Record<string, unknown> = {};
    if (route.body === "json") {
      const declared = Number(headerOf(req, "content-length"));
      const tooLarge = () =>
        sendError(res, httpApiError("PAYLOAD_TOO_LARGE", `The request body is larger than ${config.maxBodyBytes} bytes.`, undefined, { maxBytes: config.maxBodyBytes }));
      if (Number.isFinite(declared) && declared > config.maxBodyBytes) {
        await tooLarge();
        return;
      }
      let raw: Buffer;
      try {
        raw = await readBody(req, config.maxBodyBytes);
      } catch (error) {
        if (error instanceof BodyTooLarge) await tooLarge();
        return;
      }
      if (raw.length > 0) {
        const type = mediaTypeOf(headerOf(req, "content-type"));
        if (type !== "application/json") {
          await sendError(
            res,
            httpApiError(
              "UNSUPPORTED_MEDIA_TYPE",
              `${route.method} ${route.path} takes a JSON body sent as application/json, not ${type === "" ? "a body with no media type" : type}.`,
              "Send Content-Type: application/json.",
              { contentType: type },
            ),
          );
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString("utf-8"));
        } catch {
          await sendError(res, usageError("The request body is not valid JSON."));
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          await sendError(res, usageError("The request body must be a JSON object."));
          return;
        }
        body = parsed as Record<string, unknown>;
      } else if (route.request?.required) {
        await sendError(res, usageError(`${route.method} ${route.path} needs a JSON body.`));
        return;
      }
      if (body.schemaVersion !== undefined && body.schemaVersion !== CONTRACT_VERSION) {
        await sendError(res, versionRefusal(body.schemaVersion));
        return;
      }
    }

    const ctx: RouteContext = {
      engine: deps.engine,
      store: deps.store,
      orchestrator: deps.orchestrator,
      stateDir: deps.stateDir,
      runtimeId: deps.runtimeId,
      capabilities: deps.capabilities,
      config,
      params,
      query: url.searchParams,
      body,
      req,
      headers: versionHeaders,
      redact,
      redactHeaders,
      track(stream) {
        streams.add(stream);
        res.once("close", () => streams.delete(stream));
      },
    };
    let result: RouteResult;
    try {
      result = await route.handler(ctx);
    } catch (error) {
      if (req.destroyed || res.destroyed) return;
      const message = error instanceof Error ? error.message : String(error);
      log(`api: ${route.method} ${route.path} failed: ${message}`);
      await sendError(res, jobError("RUNTIME_ERROR", `The runtime failed to handle ${route.method} ${route.path}: ${message}`));
      return;
    }
    await respond(res, result);
  };

  const server = createServer((req, res) => {
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    handle(req, res).catch((error: unknown) => {
      log(`api: request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent && !res.destroyed) void sendError(res, jobError("RUNTIME_ERROR", "The runtime failed to handle the request."));
      else if (!res.writableEnded) res.destroy();
    });
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    else socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const endStreams = () => {
    for (const stream of [...streams]) stream.end();
    streams.clear();
  };

  return {
    host: address.address,
    port: address.port,
    url: apiUrlOf(address.address, address.port),
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        endStreams();
        server.closeIdleConnections();
        const grace = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
        grace.unref();
      });
    },
    destroy() {
      server.close();
      endStreams();
      server.closeAllConnections();
    },
  };
}
