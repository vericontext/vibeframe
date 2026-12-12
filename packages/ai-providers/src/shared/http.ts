/**
 * The one way providers talk HTTP: retries on rate limits and transient
 * server errors, honours `Retry-After`, and turns every failure into a
 * classified `ProviderError` that never carries the API key.
 * `withSingleAttempt` turns the retries off for one call tree, and
 * `fetchDeclaredBytes` downloads with the size and digest the server declared.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { ProviderError, classifyProviderError, type ProviderErrorKind } from "./errors.js";

export interface ProviderRequestOptions {
  /** Attempts for 429/502/503/504 and network errors, including the first. Default 3. */
  attempts?: number;
  /** Base backoff before the second attempt, doubled each time. Default 1000 ms. */
  backoffMs?: number;
  /** Abort the request after this long. Default 60 s. */
  timeoutMs?: number;
  /** Pull a readable message (and code) out of an error body. Default: common JSON shapes. */
  parseError?: (body: string) => { message: string; code?: string };
  /**
   * Provider-specific classification, tried before the generic one (e.g.
   * Kling sends exhausted credits as 429 with code 1102). Return undefined
   * to fall back to `classifyProviderError`.
   */
  classify?: (input: { status: number; message: string; code?: string }) => ProviderErrorKind | undefined;
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);

/** Set while `withSingleAttempt` runs: every `providerRequest` in it makes one attempt. */
const singleAttempt = new AsyncLocalStorage<true>();

/**
 * Run `fn` with every `providerRequest` it makes (directly or through a
 * provider) limited to one attempt, whatever its `attempts` option says.
 *
 * A request that dies on the network may still have reached the provider,
 * so retrying a paid submit can start a second paid job. A caller that
 * records each submit durably, and treats an ambiguous failure as "the
 * provider may have it", wraps the submit in this instead of letting the
 * transport retry it. Calls outside it keep their retries.
 */
export function withSingleAttempt<T>(fn: () => Promise<T>): Promise<T> {
  return singleAttempt.run(true, fn);
}

/**
 * Read `message` / `error` / `detail` from the JSON error bodies providers
 * return. Google's Interactions API wraps its error in a one-element array
 * (`[{"error": {...}}]`, probe 2026-10-28), so a top-level array is read by
 * its first element.
 */
export function parseErrorBody(body: string): { message: string; code?: string } {
  try {
    const parsed = JSON.parse(body) as unknown;
    const data = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return { message: body.trim() || "empty response" };
    const pick = (value: unknown): string | undefined => {
      if (typeof value === "string") return value;
      if (Array.isArray(value)) return value.map(pick).filter(Boolean).join("; ") || undefined;
      if (value && typeof value === "object") {
        const v = value as Record<string, unknown>;
        return pick(v.message) ?? pick(v.msg) ?? pick(v.detail) ?? pick(v.error);
      }
      return undefined;
    };
    const message = pick(data.error) ?? pick(data.message) ?? pick(data.detail) ?? body;
    const rawCode = data.code ?? data.failureCode ?? (data.error as Record<string, unknown> | undefined)?.code;
    return { message, code: typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : undefined };
  } catch {
    return { message: body.trim() || "empty response" };
  }
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 60_000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.min(Math.max(date - Date.now(), 0), 60_000);
}

/**
 * `fetch` for provider APIs. Resolves with an OK response; throws a
 * `ProviderError` for every other outcome once retries are spent.
 */
export async function providerRequest(
  provider: string,
  url: string,
  init: RequestInit = {},
  options: ProviderRequestOptions = {}
): Promise<Response> {
  const attempts = singleAttempt.getStore() ? 1 : (options.attempts ?? 3);
  const backoffMs = options.backoffMs ?? 1000;
  const parse = options.parseError ?? parseErrorBody;
  const method = (init.method ?? "GET").toUpperCase();
  const where = `${method} ${new URL(url).pathname}`;

  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 60_000) });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      if (attempt < attempts && !timedOut) {
        await sleep(backoffMs * 2 ** (attempt - 1));
        continue;
      }
      throw new ProviderError({
        kind: timedOut ? "timeout" : "network",
        provider,
        message: `${where} failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    if (response.ok) return response;

    const { message, code } = parse(await response.text());
    const full = `${where} -> ${response.status}: ${message}`;
    const kind = options.classify?.({ status: response.status, message, code });
    const error = kind
      ? new ProviderError({ kind, provider, status: response.status, code, message: full })
      : classifyProviderError({ provider, status: response.status, code, message: full });
    // A 429 can mean "out of credits" (quota), which waiting never fixes.
    if (RETRY_STATUS.has(response.status) && error.retryable && attempt < attempts) {
      await sleep(retryAfterMs(response) ?? backoffMs * 2 ** (attempt - 1));
      continue;
    }
    throw error;
  }
}

/** Downloaded bytes with what the server declared about them, so a caller can verify them. */
export interface DeclaredBytes {
  bytes: Uint8Array;
  /** The `Content-Length` the server sent, when the body was not content-encoded. */
  declaredBytes?: number;
  /** The sha-256 the server declared (`Repr-Digest`, `Content-Digest`, or `Digest`), as lowercase hex. */
  declaredSha256?: string;
}

/** The sha-256 in one digest header (`sha-256=:base64:`, or the older `SHA-256=base64`), as lowercase hex. */
function sha256FromDigestHeader(header: string): string | undefined {
  for (const member of header.split(",")) {
    const at = member.indexOf("=");
    if (at < 0 || member.slice(0, at).trim().toLowerCase() !== "sha-256") continue;
    const value = member.slice(at + 1).trim().replace(/^:|:$/g, "");
    if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
    const bytes = Buffer.from(value, "base64");
    if (bytes.length === 32) return bytes.toString("hex");
  }
  return undefined;
}

/**
 * What a response's headers declare about its body. Content-Length and the
 * digest headers describe the bytes as sent, and `fetch` decodes a
 * content-encoded body, so for one neither is declared.
 */
export function declaredOf(headers: Headers): Omit<DeclaredBytes, "bytes"> {
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return {};
  const declared: Omit<DeclaredBytes, "bytes"> = {};
  const length = headers.get("content-length")?.trim();
  if (length && /^\d+$/.test(length)) declared.declaredBytes = Number(length);
  for (const name of ["repr-digest", "content-digest", "digest"]) {
    const header = headers.get(name);
    const sha256 = header ? sha256FromDigestHeader(header) : undefined;
    if (sha256) {
      declared.declaredSha256 = sha256;
      break;
    }
  }
  return declared;
}

/**
 * GET `url` through `providerRequest` and return its bytes with the size
 * and digest the server declared, unchecked: the caller decides what a
 * mismatch means (a truncated or corrupted download).
 */
export async function fetchDeclaredBytes(provider: string, url: string, init: RequestInit = {}): Promise<DeclaredBytes> {
  const response = await providerRequest(provider, url, init);
  const declared = declaredOf(response.headers);
  return { bytes: new Uint8Array(await response.arrayBuffer()), ...declared };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
