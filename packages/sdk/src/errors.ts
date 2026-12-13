/**
 * The one error class the client throws for a refusal.
 *
 * Every non-2xx response becomes a `VibeFrameApiError` carrying the
 * runtime's structured error (`code`, `message`, `suggestion`, `retryable`,
 * `data`) and the HTTP `status`. The codes are the ones the CLI exits with
 * and the MCP tools return (`POLICY_DENIED`, `BUDGET_EXCEEDED`,
 * `JOB_NOT_FOUND`, `RUNTIME_UNAUTHORIZED`, ...). A body that is not the
 * structured shape still yields a typed error with the status and the code
 * `HTTP_ERROR`. Failures the client detects itself have status 0:
 * `TIMEOUT` (a wait ran out), `STREAM_INTERRUPTED` (an event stream kept
 * dropping) and `INVALID_RESPONSE` (a 2xx body that is not what the API
 * sends).
 */

import type { ApiErrorObject } from "./types.js";

export interface VibeFrameApiErrorInit {
  code: string;
  message: string;
  status: number;
  retryable?: boolean;
  suggestion?: string;
  errorKind?: string;
  exitCode?: number;
  data?: Record<string, unknown>;
}

export class VibeFrameApiError extends Error {
  readonly code: string;
  /** The HTTP status; 0 for a failure the client detected without a response. */
  readonly status: number;
  readonly retryable: boolean;
  readonly suggestion: string | undefined;
  readonly errorKind: string | undefined;
  /** The exit code the CLI would have used for the same refusal. */
  readonly exitCode: number | undefined;
  /** Structured context, e.g. `rule` for `POLICY_DENIED`. */
  readonly data: Record<string, unknown> | undefined;

  constructor(init: VibeFrameApiErrorInit) {
    super(init.message);
    this.name = "VibeFrameApiError";
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable ?? false;
    this.suggestion = init.suggestion;
    this.errorKind = init.errorKind;
    this.exitCode = init.exitCode;
    this.data = init.data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function structuredError(body: unknown): ApiErrorObject | undefined {
  if (!isRecord(body) || !isRecord(body.error)) return undefined;
  const error = body.error;
  if (typeof error.code !== "string" || typeof error.message !== "string") return undefined;
  return error as unknown as ApiErrorObject;
}

/** The typed error for a non-2xx response; reads (and so consumes) its body. */
export async function errorFromResponse(response: Response): Promise<VibeFrameApiError> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    // The body could not be read: the status still says what happened.
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const error = structuredError(parsed);
  if (error) {
    return new VibeFrameApiError({
      code: error.code,
      message: error.message,
      status: response.status,
      retryable: error.retryable === true,
      ...(error.suggestion !== undefined ? { suggestion: error.suggestion } : {}),
      ...(error.errorKind !== undefined ? { errorKind: error.errorKind } : {}),
      ...(typeof error.exitCode === "number" ? { exitCode: error.exitCode } : {}),
      ...(isRecord(error.data) ? { data: error.data } : {}),
    });
  }
  const statusText = response.statusText ? ` ${response.statusText}` : "";
  return new VibeFrameApiError({
    code: "HTTP_ERROR",
    message: `The runtime answered HTTP ${response.status}${statusText} without a structured error.`,
    status: response.status,
    retryable: response.status >= 500,
    data: { body: text.slice(0, 1024) },
  });
}
