/**
 * A small client for the runtime's HTTP execution API, for the CLI's
 * `--runtime-url` targeting.
 *
 * The CLI cannot import `@vibeframe/sdk` (the SDK depends on the CLI for
 * its tests), so this is its own minimal `fetch` caller. It sends one
 * request with the bearer token and the schema version, and answers with
 * the response body, or with the `StructuredError` rebuilt from the body's
 * `error` object, so a refusal over HTTP exits the CLI exactly as the same
 * refusal would locally. Nothing answering at the URL is
 * `RUNTIME_NOT_RUNNING` naming the URL; an answer that is not the API's
 * JSON is `RUNTIME_PROTOCOL_ERROR`.
 *
 * It reads no state directory and no lock file: the URL and the token are
 * all it knows about the runtime.
 */

import { ExitCode, jobError, usageError, type StructuredError } from "../commands/output.js";
import { CONTRACT_VERSION } from "../execution/contract.js";

/** A runtime named by its API's base URL, and the token it wants. */
export interface RuntimeTarget {
  url: string;
  token?: string;
}

export type ApiCallResult = { ok: true; result: Record<string, unknown> } | { ok: false; failure: StructuredError };

export interface ApiCallOptions {
  query?: Record<string, string | number | undefined>;
  /** Sent as JSON. */
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** How long to wait for the whole answer. Default 60 s. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The base URL without a trailing slash, or the usage error that says why it is not one. */
function baseUrlOf(url: string): { base: string } | { failure: StructuredError } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { failure: usageError(`--runtime-url "${url}" is not a URL.`, "Give the runtime's apiUrl, e.g. http://127.0.0.1:4711 (vibe runtime status shows it).") };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { failure: usageError(`--runtime-url must be an http or https URL, not ${parsed.protocol}.`) };
  }
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    return { failure: usageError("--runtime-url is the API's base URL: no query, fragment, or credentials (give the token with --runtime-token).") };
  }
  return { base: parsed.href.replace(/\/+$/, "") };
}

function protocolError(target: RuntimeTarget, why: string): StructuredError {
  return jobError("RUNTIME_PROTOCOL_ERROR", `The runtime at ${target.url} ${why}.`, "Check that --runtime-url is the apiUrl of a VibeFrame runtime (vibe runtime status shows it).");
}

/** Rebuild the `StructuredError` a refusal's body carries; undefined when it carries none. */
function structuredErrorOf(body: Record<string, unknown>): StructuredError | undefined {
  const error = body.error;
  if (!isObject(error) || typeof error.code !== "string" || typeof error.message !== "string") return undefined;
  return {
    success: false,
    error: error.message,
    message: error.message,
    code: error.code,
    exitCode: typeof error.exitCode === "number" ? (error.exitCode as ExitCode) : ExitCode.GENERAL,
    ...(typeof error.suggestion === "string" ? { suggestion: error.suggestion } : {}),
    retryable: error.retryable === true,
    ...(typeof error.errorKind === "string" ? { errorKind: error.errorKind } : {}),
    ...(isObject(error.data) ? { data: error.data } : {}),
  };
}

/** Send one request to the runtime's API and read its JSON answer. */
export async function callApi(target: RuntimeTarget, method: "GET" | "POST", path: string, options: ApiCallOptions = {}): Promise<ApiCallResult> {
  const parsed = baseUrlOf(target.url);
  if ("failure" in parsed) return { ok: false, failure: parsed.failure };
  const url = new URL(`${parsed.base}${path}`);
  for (const [name, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  const headers: Record<string, string> = {
    Accept: "application/json",
    "VibeFrame-Schema-Version": CONTRACT_VERSION,
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(target.token ? { Authorization: `Bearer ${target.token}` } : {}),
    ...options.headers,
  };

  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, failure: protocolError(target, `did not answer ${method} ${path} within ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`) };
    }
    return {
      ok: false,
      failure: jobError(
        "RUNTIME_NOT_RUNNING",
        `Nothing answers at ${target.url}.`,
        "Check --runtime-url (vibe runtime status on the runtime's machine shows its apiUrl), or start one there with: vibe runtime start",
        { runtimeUrl: target.url },
      ),
    };
  }

  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, failure: protocolError(target, `answered ${method} ${path} with HTTP ${response.status} and a body that is not JSON`) };
  }
  if (!isObject(body)) return { ok: false, failure: protocolError(target, `answered ${method} ${path} with a JSON body that is not an object`) };
  if (!response.ok) {
    const failure = structuredErrorOf(body) ?? protocolError(target, `answered ${method} ${path} with HTTP ${response.status} and no structured error`);
    if (response.status === 401 && !target.token) {
      failure.suggestion =
        "No token was sent: give it with --runtime-token. $VIBEFRAME_RUNTIME_TOKEN goes only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url.";
    }
    return { ok: false, failure };
  }
  return { ok: true, result: body };
}
