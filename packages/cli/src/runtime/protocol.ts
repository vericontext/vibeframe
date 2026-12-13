/**
 * The client-to-runtime wire protocol.
 *
 * Newline-delimited JSON over a loopback TCP connection: each line a client
 * writes is one request `{id, token, method, params}`, and the runtime
 * answers each with one line `{id, ok, result}` or `{id, ok:false, error}`.
 * The token is the one the runtime wrote into its owner-only lock file; it
 * is compared in constant time, and a line that is not a well-formed
 * request, is longer than `MAX_LINE_BYTES`, or carries the wrong token is
 * answered with an error before anything reads or writes the job store.
 */

import { createHash, timingSafeEqual } from "node:crypto";

import type { StructuredError } from "../commands/output.js";
import type { LocalResources } from "./local-resources.js";

/** The longest request or response line either side accepts. */
export const MAX_LINE_BYTES = 1024 * 1024;

export const RUNTIME_METHODS = [
  "ping",
  "capabilities",
  "submit",
  "cancel",
  "retry",
  "approve",
  "reject",
  "workflow_start",
  "workflow_resume",
  "workflow_approve",
  "workflow_reject",
] as const;
export type RuntimeMethod = (typeof RUNTIME_METHODS)[number];

export interface RuntimeRequest {
  id: number;
  token: string;
  method: RuntimeMethod;
  params?: Record<string, unknown>;
}

export type RuntimeResponse = { id: number | null; ok: true; result: unknown } | { id: number | null; ok: false; error: StructuredError };

/** What `ping` answers: who is listening and what it holds. */
export interface PingResult {
  nonce: string;
  pid: number;
  counts: Record<string, number>;
}

/** What `capabilities` answers: what the runtime's machine can run locally, and its local concurrency limit. */
export interface CapabilitiesResult {
  capabilities: LocalResources;
}

/** Constant-time token comparison. Hashing first makes both sides the same length. */
export function tokensEqual(given: string, expected: string): boolean {
  const a = createHash("sha256").update(given, "utf-8").digest();
  const b = createHash("sha256").update(expected, "utf-8").digest();
  return timingSafeEqual(a, b);
}

/** Parse one request line; a string says what is wrong with it. */
export function parseRequest(line: string): RuntimeRequest | string {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return "The request is not valid JSON.";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "The request is not a JSON object.";
  const v = value as Record<string, unknown>;
  if (!Number.isInteger(v.id)) return "The request has no integer id.";
  if (typeof v.token !== "string") return "The request carries no token.";
  if (typeof v.method !== "string" || !(RUNTIME_METHODS as readonly string[]).includes(v.method)) {
    return `Unknown method; the runtime answers ${RUNTIME_METHODS.join(", ")}.`;
  }
  if (v.params !== undefined && (!v.params || typeof v.params !== "object" || Array.isArray(v.params))) {
    return "The request params must be a JSON object.";
  }
  return { id: v.id as number, token: v.token, method: v.method as RuntimeMethod, ...(v.params ? { params: v.params as Record<string, unknown> } : {}) };
}

/** The id of a line that may not parse, so an error response can still name it. */
export function requestIdOf(line: string): number | null {
  try {
    const id = (JSON.parse(line) as { id?: unknown } | null)?.id;
    return Number.isInteger(id) ? (id as number) : null;
  } catch {
    return null;
  }
}

export function encodeLine(message: RuntimeRequest | RuntimeResponse): string {
  return `${JSON.stringify(message)}\n`;
}

/**
 * Split a byte stream into lines. `push` returns the complete lines in the
 * chunk, or `overflow` once the unfinished line passes the limit.
 */
export function createLineReader(limit = MAX_LINE_BYTES): { push(chunk: Buffer): string[] | "overflow" } {
  let pending: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      const lines: string[] = [];
      let newline = pending.indexOf(0x0a);
      while (newline >= 0) {
        if (newline > limit) return "overflow";
        lines.push(pending.subarray(0, newline).toString("utf-8"));
        pending = pending.subarray(newline + 1);
        newline = pending.indexOf(0x0a);
      }
      if (pending.length > limit) return "overflow";
      return lines;
    },
  };
}
