/**
 * Structured errors over HTTP.
 *
 * The API answers a refusal with the same `StructuredError` the CLI exits
 * with and the MCP tools return, wrapped as `{schemaVersion, error: {code,
 * message, suggestion, retryable, errorKind, exitCode, data}}`, under the
 * HTTP status its code maps to: 400 for usage, validation and version
 * errors, 401 for a missing or wrong token, 402 for the budget, 403 for
 * the policy, approval and path or URL rules and for a request a web page
 * sent, 404 for anything not found, 409 for idempotency and job-state
 * conflicts, 413 for a body too large, 415 for a JSON body not sent as
 * JSON, 422 for a request routing finds no eligible provider for (or whose
 * named provider its own routing constraints exclude), 502 for a remote
 * artifact URL that could not be fetched, and 500 otherwise.
 */

import { ExitCode, type StructuredError } from "../commands/output.js";
import { CONTRACT_VERSION } from "../execution/contract.js";

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  USAGE_ERROR: 400,
  SCHEMA_VERSION_UNSUPPORTED: 400,
  RUNTIME_PROTOCOL_ERROR: 400,
  RUNTIME_UNAUTHORIZED: 401,
  BUDGET_EXCEEDED: 402,
  WORKFLOW_BUDGET_EXCEEDED: 402,
  POLICY_DENIED: 403,
  APPROVAL_NOT_ALLOWED: 403,
  APPROVAL_REQUIRED: 403,
  PATH_NOT_ALLOWED: 403,
  URL_NOT_ALLOWED: 403,
  ORIGIN_NOT_ALLOWED: 403,
  HOST_NOT_ALLOWED: 403,
  WORKFLOW_PATH_OUTSIDE_ROOT: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  JOB_NOT_CANCELLABLE: 409,
  JOB_ALREADY_TERMINAL: 409,
  JOB_NOT_RETRYABLE: 409,
  RETRY_NEEDS_ACKNOWLEDGEMENT: 409,
  JOB_NOT_WAITING_APPROVAL: 409,
  WORKFLOW_NOT_WAITING_APPROVAL: 409,
  WORKFLOW_NOT_RESUMABLE: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  NO_ELIGIBLE_PROVIDER: 422,
  PROVIDER_NOT_ELIGIBLE: 422,
  REMOTE_FETCH_FAILED: 502,
};

/** The HTTP status a structured error is answered with. */
export function httpStatusOf(error: StructuredError): number {
  const known = STATUS_BY_CODE[error.code];
  if (known !== undefined) return known;
  if (error.code.endsWith("_NOT_FOUND")) return 404;
  // Every other refusal of the caller's input (workflow validation included) exits with USAGE.
  if (error.exitCode === ExitCode.USAGE) return 400;
  return 500;
}

/** The error object of a response body. */
export interface ApiErrorObject {
  code: string;
  message: string;
  suggestion?: string;
  retryable: boolean;
  errorKind?: string;
  exitCode: number;
  data?: Record<string, unknown>;
}

/** The body of an error response. */
export function errorBody(error: StructuredError): { schemaVersion: string; error: ApiErrorObject } {
  return {
    schemaVersion: CONTRACT_VERSION,
    error: {
      code: error.code,
      message: error.message ?? error.error,
      ...(error.suggestion !== undefined ? { suggestion: error.suggestion } : {}),
      retryable: error.retryable,
      ...(error.errorKind !== undefined ? { errorKind: error.errorKind } : {}),
      exitCode: error.exitCode,
      ...(error.data !== undefined ? { data: error.data } : {}),
    },
  };
}
