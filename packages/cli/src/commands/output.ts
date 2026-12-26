/**
 * @module output
 * @description Shared output helper for --json structured output support.
 */

import chalk from "chalk";
import ora from "ora";
import { isProviderError } from "@vibeframe/ai-providers";
import { ApiKeyError } from "../utils/api-key-error.js";
import { InputError } from "./validate.js";
import { StateDirError } from "../jobs/paths.js";
import { actualCostSince } from "./_shared/actual-cost.js";
import { writeStdout } from "../utils/stdout-guard.js";

// ── Exit Codes ───────────────────────────────────────────────────────────

export enum ExitCode {
  SUCCESS = 0,
  GENERAL = 1,
  USAGE = 2,
  NOT_FOUND = 3,
  AUTH = 4,
  API_ERROR = 5,
  NETWORK = 6,
}

// ── Structured Errors ────────────────────────────────────────────────────

export interface StructuredError {
  success: false;
  error: string;
  message?: string;
  code: string;
  exitCode: ExitCode;
  suggestion?: string;
  retryWith?: string[];
  recoverable?: boolean;
  retryable: boolean;
  /** The provider error kind (`auth`, `quota`, `likeness`, ...) when a provider call failed. */
  errorKind?: string;
  /**
   * Structured context carried alongside the failure, so a refusal can hand
   * back the evidence it refused on instead of forcing a second call. Used by
   * the `--max-cost` gate to return the priced build plan with the refusal.
   */
  data?: Record<string, unknown>;
}

export function usageError(msg: string, suggestion?: string): StructuredError {
  return { success: false, error: msg, code: "USAGE_ERROR", exitCode: ExitCode.USAGE, suggestion, retryable: false };
}

/** Provider-specific error hints based on error message patterns.
 *
 * Ordering matters — the first match wins. Billing checks precede rate-limit
 * checks because providers (notably Kling) return HTTP 429 for "Account
 * balance not enough" — a non-retryable billing issue that would otherwise
 * be misclassified as a transient rate limit and mislead the user.
 */
const PROVIDER_ERROR_HINTS: Array<{ pattern: RegExp; suggestion: string; retryable: boolean }> = [
  // Billing (must precede the 429 rate-limit pattern)
  { pattern: /402|payment.*required|billing|INSUFFICIENT_BALANCE|insufficient.*(credit|funds|balance)|balance.*(not.*enough|insufficient)|credits?.*exhausted|account.*balance/i, suggestion: "Account balance or credits exhausted. Top up at the provider dashboard, or try -p <other-provider>.", retryable: false },
  // Rate limits / quota
  { pattern: /429|rate.?limit|too many requests/i, suggestion: "Rate limited. Wait 30-60 seconds and retry, or check your plan's rate limits.", retryable: true },
  { pattern: /RESOURCE_EXHAUSTED|quota.*exceeded|requests.*per.*(minute|day)/i, suggestion: "Quota exceeded. Wait for the quota window to reset, or upgrade your plan. Consider -p <other-provider> to use a different provider.", retryable: true },
  // Auth
  { pattern: /401|unauthorized|(invalid|incorrect).*api.?key|invalid_api_key|authentication.*(failed|error)|missing.*api.?key|did not start with 'key_'/i, suggestion: "API key is invalid or expired. Run 'vibe setup' to update, or check the key at the provider's dashboard.", retryable: false },
  { pattern: /403|forbidden|permission.*denied/i, suggestion: "Access denied. Your API key may lack required permissions, or the feature requires a paid plan.", retryable: false },
  // Server
  { pattern: /500|internal.*error|server.*error/i, suggestion: "Provider server error. Retry in a few minutes.", retryable: true },
  { pattern: /503|service.*unavailable|overloaded|overloaded_error/i, suggestion: "Provider is temporarily overloaded. Retry in 1-2 minutes, or switch provider with -p.", retryable: true },
  { pattern: /timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|socket.*hang.?up/i, suggestion: "Request timed out. The provider may be slow. Retry, or try a different provider with -p flag.", retryable: true },
  // Content policy
  { pattern: /content.*(policy|filter)|safety|moderation|blocked.*(by|due)|content_policy_violation|restricted.*content/i, suggestion: "Content was blocked by the provider's safety filter. Rephrase your prompt to avoid sensitive terms.", retryable: false },
  // Model / context
  { pattern: /context_length_exceeded|maximum.*context.*length|token.*limit.*exceeded|prompt.*too.*long/i, suggestion: "Input exceeds the model's context window. Shorten the prompt, or use a model with larger context (run 'vibe schema <command>' for options).", retryable: false },
  { pattern: /model.*not.*found|invalid.*model|unknown.*model|model_not_found/i, suggestion: "The specified model is unavailable. Check 'vibe schema <command>' for valid model options.", retryable: false },
  // Provider-specific
  { pattern: /voice.*not.*found|voice_not_found|invalid.*voice.?id/i, suggestion: "Voice ID not found. Run 'vibe audio list-voices' to list available voices, then pass --voice <id>.", retryable: false },
  { pattern: /character.*(count|limit).*exceeded|invalid_character_count/i, suggestion: "Text exceeds the TTS provider's character limit. Shorten the text or split into chunks.", retryable: false },
  { pattern: /invalid.*aspect.*ratio|unsupported.*aspect.*ratio|unsupported.*resolution/i, suggestion: "This aspect ratio or resolution isn't supported by the chosen model. Check 'vibe schema <command>' for supported values.", retryable: false },
  { pattern: /invalid.*file.*format|unsupported.*(format|codec)|unsupported.*media.?type/i, suggestion: "Input file format not supported. Convert to MP4/MP3/PNG first with 'ffmpeg'.", retryable: false },
  { pattern: /region.*(restriction|not.*supported|unavailable)|geo.?blocked/i, suggestion: "Provider unavailable in your region. Try -p <other-provider>, or use a supported region.", retryable: false },
  { pattern: /task.*(not.*found|expired)|job.*(not.*found|expired)/i, suggestion: "The async task expired or was never created. Re-run the command to start a new task.", retryable: true },
];

export function apiError(msg: string, retryable = false): StructuredError {
  // Check for provider-specific hints
  for (const hint of PROVIDER_ERROR_HINTS) {
    if (hint.pattern.test(msg)) {
      return { success: false, error: msg, code: "API_ERROR", exitCode: ExitCode.API_ERROR, suggestion: hint.suggestion, retryable: hint.retryable };
    }
  }
  return { success: false, error: msg, code: "API_ERROR", exitCode: ExitCode.API_ERROR, suggestion: retryable ? "Retry the command." : undefined, retryable };
}

/**
 * The structured error for a failed provider call, chosen by its error kind
 * (`ProviderError.kind`) instead of by matching provider wording.
 */
export function providerFailure(message: string, kind?: string): StructuredError {
  if (kind === "auth") {
    return {
      success: false,
      error: message,
      code: "AUTH_ERROR",
      exitCode: ExitCode.AUTH,
      suggestion: "The provider rejected the API key. Check it in the provider's dashboard, then update it with 'vibe setup' or in .env.",
      retryable: false,
      errorKind: kind,
    };
  }
  if (kind === "invalid-request" || kind === "unsupported" || kind === "model-retired") {
    return { ...usageError(message), errorKind: kind };
  }
  if (kind === "unconfirmed") {
    return {
      success: false,
      error: message,
      code: "API_ERROR",
      exitCode: ExitCode.API_ERROR,
      suggestion: "Check the provider's dashboard for this request before running the command again: a second run can be billed twice.",
      retryable: false,
      errorKind: kind,
    };
  }
  const retryable = kind === "rate-limit" || kind === "provider" || kind === "network" || kind === "timeout";
  return { ...apiError(message, retryable), ...(kind ? { errorKind: kind } : {}) };
}

/**
 * The structured error for an exception caught by a command's catch-all,
 * chosen by the error's type, never its wording:
 *
 * - `ApiKeyError` (a provider key is not configured) → `API_KEY_MISSING`,
 *   exit 4, with the "Set X in .env, or run: vibe setup" suggestion.
 * - `InputError` (a validator rejected user input) → `USAGE_ERROR`, exit 2.
 * - `ProviderError` → {@link providerFailure} by its `kind`.
 * - anything else → `apiError` (default) or `generalError` (`fallback: "general"`
 *   for local work such as FFmpeg).
 *
 * `prefix` names the failed step ("Video generation failed") and is put in
 * front of the message for the last two cases; a missing key keeps its own
 * message so every command reports it identically.
 */
export function failureFromError(
  error: unknown,
  prefix?: string,
  options: { retryable?: boolean; fallback?: "api" | "general" } = {}
): StructuredError {
  if (error instanceof ApiKeyError) return error.toStructured();
  // Bad input is the caller's to fix, not a provider failure to retry.
  if (error instanceof InputError) return usageError(error.message);
  if (error instanceof StateDirError) {
    return jobError("STATE_DIR_UNSAFE", error.message, "Use a directory you own with mode 0700 (VIBEFRAME_RUNTIME_DIR or --state-dir), or fix this one with chmod 700.");
  }
  const message = error instanceof Error ? error.message : String(error);
  const text = prefix ? `${prefix}: ${message}` : message;
  if (isProviderError(error)) return providerFailure(text, error.kind);
  return options.fallback === "general" ? generalError(text) : apiError(text, options.retryable ?? false);
}

/**
 * A failed executor result. `error` is the message text; `failure` is the
 * structured error (code, exit code, provider error kind, suggestion) chosen
 * where the failure happened. The CLI exits with `failure`, and the MCP tool
 * and YAML pipeline report it, so no caller classifies an error by wording.
 */
export interface ExecutorFailure {
  success: false;
  error: string;
  failure: StructuredError;
}

/** Wrap a structured error as a failed executor result. */
export function executorFailure(failure: StructuredError): ExecutorFailure {
  return { success: false, error: failure.error, failure };
}

export function notFoundError(path: string): StructuredError {
  return { success: false, error: `File not found: ${path}`, code: "NOT_FOUND", exitCode: ExitCode.NOT_FOUND, retryable: false };
}

export function generalError(msg: string, suggestion?: string): StructuredError {
  return { success: false, error: msg, code: "ERROR", exitCode: ExitCode.GENERAL, suggestion, retryable: false };
}

// ── Durable jobs and the local runtime ───────────────────────────────────

/** The refusals of `vibe job` and `vibe runtime`, each with the exit code it leaves with. */
const JOB_ERROR_EXIT = {
  JOB_NOT_FOUND: ExitCode.NOT_FOUND,
  IDEMPOTENCY_CONFLICT: ExitCode.USAGE,
  JOB_NOT_CANCELLABLE: ExitCode.USAGE,
  JOB_ALREADY_TERMINAL: ExitCode.USAGE,
  JOB_NOT_RETRYABLE: ExitCode.USAGE,
  RETRY_NEEDS_ACKNOWLEDGEMENT: ExitCode.USAGE,
  JOB_NOT_WAITING_APPROVAL: ExitCode.USAGE,
  JOB_NOT_COMPLETED: ExitCode.GENERAL,
  CANCEL_NOT_CONFIRMED: ExitCode.GENERAL,
  RUNTIME_NOT_RUNNING: ExitCode.GENERAL,
  RUNTIME_ALREADY_RUNNING: ExitCode.GENERAL,
  RUNTIME_UNAUTHORIZED: ExitCode.GENERAL,
  RUNTIME_PROTOCOL_ERROR: ExitCode.GENERAL,
  RUNTIME_ERROR: ExitCode.GENERAL,
  STATE_DIR_UNSAFE: ExitCode.GENERAL,
} as const;

export type JobErrorCode = keyof typeof JOB_ERROR_EXIT;

/** A structured job or runtime refusal. Only `RUNTIME_NOT_RUNNING` is retryable: starting the runtime fixes it. */
export function jobError(code: JobErrorCode, msg: string, suggestion?: string, data?: Record<string, unknown>): StructuredError {
  return {
    success: false,
    error: msg,
    code,
    exitCode: JOB_ERROR_EXIT[code],
    suggestion,
    retryable: code === "RUNTIME_NOT_RUNNING",
    ...(data ? { data } : {}),
  };
}

// ── The execution API ────────────────────────────────────────────────────

/**
 * The refusals of the runtime's HTTP API and of the paths an HTTP caller
 * names, each with the exit code it leaves with. `PATH_NOT_ALLOWED` refuses
 * a file outside the job workspace, the artifact store and the runtime's
 * allowed roots; `URL_NOT_ALLOWED` a remote URL the SSRF rules refuse.
 * `ORIGIN_NOT_ALLOWED`, `HOST_NOT_ALLOWED` and `UNSUPPORTED_MEDIA_TYPE`
 * refuse the shapes a web page's request through the user's browser takes.
 * Only `REMOTE_FETCH_FAILED` is retryable: the remote host may answer next
 * time.
 */
const API_ERROR_EXIT = {
  SCHEMA_VERSION_UNSUPPORTED: ExitCode.USAGE,
  PATH_NOT_ALLOWED: ExitCode.USAGE,
  URL_NOT_ALLOWED: ExitCode.USAGE,
  REMOTE_FETCH_FAILED: ExitCode.GENERAL,
  ARTIFACT_NOT_FOUND: ExitCode.NOT_FOUND,
  RECEIPT_NOT_FOUND: ExitCode.NOT_FOUND,
  ROUTE_NOT_FOUND: ExitCode.NOT_FOUND,
  PAYLOAD_TOO_LARGE: ExitCode.USAGE,
  UNSUPPORTED_MEDIA_TYPE: ExitCode.USAGE,
  ORIGIN_NOT_ALLOWED: ExitCode.USAGE,
  HOST_NOT_ALLOWED: ExitCode.USAGE,
  API_BIND_UNSAFE: ExitCode.USAGE,
} as const;

export type ApiErrorCode = keyof typeof API_ERROR_EXIT;

/** A structured refusal of the execution API. */
export function httpApiError(code: ApiErrorCode, msg: string, suggestion?: string, data?: Record<string, unknown>): StructuredError {
  return {
    success: false,
    error: msg,
    code,
    exitCode: API_ERROR_EXIT[code],
    suggestion,
    retryable: code === "REMOTE_FETCH_FAILED",
    ...(data ? { data } : {}),
  };
}

// ── Execution policy and shared budget ───────────────────────────────────

/**
 * The refusals of the execution policy and the shared budget, each with a
 * fixed exit code. None is retryable as is: the request, the policy or the
 * budget has to change first (or, for `APPROVAL_REQUIRED`, someone has to
 * approve the job). `APPROVAL_NOT_ALLOWED` refuses an approval that did not
 * come from the user at the CLI.
 */
const POLICY_ERROR_EXIT = {
  POLICY_DENIED: ExitCode.GENERAL,
  BUDGET_EXCEEDED: ExitCode.GENERAL,
  APPROVAL_REQUIRED: ExitCode.GENERAL,
  APPROVAL_NOT_ALLOWED: ExitCode.USAGE,
  POLICY_INVALID: ExitCode.USAGE,
} as const;

export type PolicyErrorCode = keyof typeof POLICY_ERROR_EXIT;

/** A structured policy or budget refusal. `data.rule` names the rule for `POLICY_DENIED`. */
export function policyError(code: PolicyErrorCode, msg: string, suggestion?: string, data?: Record<string, unknown>): StructuredError {
  return {
    success: false,
    error: msg,
    code,
    exitCode: POLICY_ERROR_EXIT[code],
    suggestion,
    retryable: false,
    ...(data ? { data } : {}),
  };
}

// ── Routing ──────────────────────────────────────────────────────────────

/**
 * The refusals of routing, each with a fixed exit code. `NO_ELIGIBLE_PROVIDER`
 * means no candidate can serve the request; `PROVIDER_NOT_ELIGIBLE` means the
 * provider the request named is excluded by the request's own routing
 * constraints (placement, maximum cost), and is never replaced by another.
 * `ROUTING_CHANGED` ends a routed job whose dispatch would run on another
 * provider than the one it was accepted and reserved for (keys, the policy
 * or availability changed since); a retry decides and reserves again.
 * `data.routing` carries the whole routing decision, one reason per
 * candidate. None is retryable as is: the request, the policy or the
 * machine's setup has to change first.
 */
const ROUTING_ERROR_EXIT = {
  NO_ELIGIBLE_PROVIDER: ExitCode.GENERAL,
  PROVIDER_NOT_ELIGIBLE: ExitCode.GENERAL,
  ROUTING_CHANGED: ExitCode.GENERAL,
} as const;

export type RoutingErrorCode = keyof typeof ROUTING_ERROR_EXIT;

/** A structured routing refusal; `data.routing` is the routing decision. */
export function routingError(code: RoutingErrorCode, msg: string, suggestion: string | undefined, data: Record<string, unknown>): StructuredError {
  return { success: false, error: msg, code, exitCode: ROUTING_ERROR_EXIT[code], suggestion, retryable: false, data };
}

// ── Workflows ────────────────────────────────────────────────────────────

/**
 * The refusals and failures of a workflow (`vibe workflow`, and `vibe run`
 * on a workflow file), each with a fixed exit code. A definition the
 * validator refuses exits with USAGE; `data` names the step (and the
 * parameter, the reference or the input) at fault. None is retryable as is:
 * the file, its inputs or the run's state has to change first, or the run
 * has to be resumed.
 */
const WORKFLOW_ERROR_EXIT = {
  WORKFLOW_INVALID: ExitCode.USAGE,
  WORKFLOW_VERSION_UNSUPPORTED: ExitCode.USAGE,
  WORKFLOW_MIXED_FORMAT: ExitCode.USAGE,
  WORKFLOW_UNKNOWN_OPERATION: ExitCode.USAGE,
  WORKFLOW_UNKNOWN_PARAMETER: ExitCode.USAGE,
  WORKFLOW_INVALID_PARAMETER: ExitCode.USAGE,
  WORKFLOW_DUPLICATE_STEP: ExitCode.USAGE,
  WORKFLOW_UNKNOWN_REFERENCE: ExitCode.USAGE,
  WORKFLOW_CYCLE: ExitCode.USAGE,
  WORKFLOW_ARTIFACT_TYPE_MISMATCH: ExitCode.USAGE,
  WORKFLOW_INPUT_MISSING: ExitCode.USAGE,
  WORKFLOW_INPUT_INVALID: ExitCode.USAGE,
  WORKFLOW_PATH_OUTSIDE_ROOT: ExitCode.USAGE,
  WORKFLOW_BUDGET_EXCEEDED: ExitCode.GENERAL,
  WORKFLOW_STEP_FAILED: ExitCode.GENERAL,
  WORKFLOW_REJECTED: ExitCode.GENERAL,
  WORKFLOW_RUN_NOT_FOUND: ExitCode.NOT_FOUND,
  WORKFLOW_NOT_WAITING_APPROVAL: ExitCode.USAGE,
  WORKFLOW_NOT_RESUMABLE: ExitCode.USAGE,
  WORKFLOW_OUTPUT_CHANGED: ExitCode.GENERAL,
} as const;

export type WorkflowErrorCode = keyof typeof WORKFLOW_ERROR_EXIT;

/** A structured workflow refusal or failure. */
export function workflowError(code: WorkflowErrorCode, msg: string, suggestion?: string, data?: Record<string, unknown>): StructuredError {
  return {
    success: false,
    error: msg,
    code,
    exitCode: WORKFLOW_ERROR_EXIT[code],
    suggestion,
    retryable: false,
    ...(data ? { data } : {}),
  };
}

/**
 * The `--max-cost` refusal. A command that declines to spend is a failure, so
 * it takes the structured error path like every other refusal: `success:false`
 * on stderr, exit 1. `data` carries the priced plan the refusal was based on,
 * so an agent gets the estimate and the reason from one call.
 *
 * `recoverable: true` because the caller has two real ways forward (raise the
 * ceiling, or narrow the scope), both spelled out in `retryWith`.
 */
export function costCapError(opts: {
  estimatedCostUsd: number;
  maxCostUsd: number;
  /** Where the cap came from. Default `--max-cost`. */
  capSource?: string;
  retryWith: string[];
  data?: Record<string, unknown>;
}): StructuredError {
  return {
    success: false,
    error: `Estimated cost $${opts.estimatedCostUsd.toFixed(2)} exceeds ${opts.capSource ?? "--max-cost"} $${opts.maxCostUsd.toFixed(2)}.`,
    code: "COST_CAP_EXCEEDED",
    exitCode: ExitCode.GENERAL,
    suggestion: "Raise --max-cost or reduce the stage/provider scope.",
    retryWith: opts.retryWith,
    recoverable: true,
    retryable: false,
    data: opts.data,
  };
}

/**
 * Spinners made by {@link spinner}, so {@link exitWithError} can clear one
 * that is still spinning when a step throws (for example a missing key
 * raised inside an executor) instead of leaving a stale frame above the
 * error message.
 */
const liveSpinners = new Set<ReturnType<typeof ora>>();

/** Output structured error then exit */
export function exitWithError(err: StructuredError): never {
  for (const live of liveSpinners) {
    if (live.isSpinning) live.stop();
  }
  if (isJsonMode()) {
    console.error(JSON.stringify({
      ...err,
      message: err.message ?? err.error,
      recoverable: err.recoverable ?? err.retryable,
      retryWith: err.retryWith ?? (err.suggestion ? [err.suggestion] : []),
    }, null, 2));
  } else {
    console.error(chalk.red(`\n  ${err.error}`));
    if (err.suggestion) {
      console.error(chalk.dim(`  ${err.suggestion}`));
    }
    // Show one concrete way forward. The JSON branch already carries the full
    // list; a terminal user only needs the first one to keep moving.
    if (err.retryWith && err.retryWith.length > 0) {
      console.error(chalk.dim(`  Retry: ${err.retryWith[0]}`));
    }
    console.error();
  }
  process.exit(err.exitCode);
}

// ── Output Modes ─────────────────────────────────────────────────────────

/** Check if --json flag is active */
export function isJsonMode(): boolean {
  return process.env.VIBE_JSON_OUTPUT === "1";
}

/** Check if --quiet flag is active */
export function isQuietMode(): boolean {
  return process.env.VIBE_QUIET_OUTPUT === "1";
}

// ── Cost Estimation ──────────────────────────────────────────────────────

/** Estimated cost ranges by command */
export const COST_ESTIMATES: Record<string, { min: number; max: number; unit: string }> = {
  // Free
  "detect scenes": { min: 0, max: 0, unit: "free" },
  "detect silence": { min: 0, max: 0, unit: "free" },
  "detect beats": { min: 0, max: 0, unit: "free" },
  "edit silence-cut": { min: 0, max: 0, unit: "free" },
  "edit fade": { min: 0, max: 0, unit: "free" },
  "edit noise-reduce": { min: 0, max: 0, unit: "free" },
  "edit interpolate": { min: 0, max: 0, unit: "free" },
  "edit upscale": { min: 0, max: 0, unit: "free" },
  // Low
  "inspect media": { min: 0.01, max: 0.10, unit: "per call" },
  // `--cheap` is free; the Gemini review is the paid part.
  "inspect render": { min: 0, max: 0.10, unit: "per video" },
  "generate image": { min: 0.01, max: 0.07, unit: "per image" },
  // image.generate is paid; the mock provider and the local media operations are free.
  "operation execute": { min: 0, max: 0.07, unit: "per operation" },
  "generate thumbnail": { min: 0.01, max: 0.05, unit: "per image" },
  // One narration line and one backdrop image.
  "scene add": { min: 0.01, max: 0.10, unit: "per scene" },
  "generate storyboard": { min: 0.01, max: 0.05, unit: "per call" },
  "audio transcribe": { min: 0.01, max: 0.10, unit: "per minute" },
  "edit caption": { min: 0.01, max: 0.10, unit: "per video" },
  "edit jump-cut": { min: 0.01, max: 0.10, unit: "per video" },
  "edit translate-srt": { min: 0.01, max: 0.05, unit: "per file" },
  "remix animated-caption": { min: 0.01, max: 0.10, unit: "per video" },
  "audio isolate": { min: 0.01, max: 0.20, unit: "per file" },
  // Medium
  "generate narration": { min: 0.05, max: 0.30, unit: "per request" },
  "generate sound-effect": { min: 0.05, max: 0.20, unit: "per request" },
  "generate music": { min: 0.05, max: 0.50, unit: "per request" },
  "generate motion": { min: 0.01, max: 0.10, unit: "per generation" },
  "edit grade": { min: 0.01, max: 0.05, unit: "per video" },
  "edit speed-ramp": { min: 0.05, max: 0.15, unit: "per video" },
  // Claude Vision on up to 30 frames; `--focus center` is free (callers pass costUsd: 0).
  "edit reframe": { min: 0, max: 0.30, unit: "per video" },
  "edit text-overlay": { min: 0, max: 0.05, unit: "per video" },
  "edit motion-overlay": { min: 0, max: 0.10, unit: "per video" },
  // High
  "generate video": { min: 0.50, max: 5.00, unit: "per video" },
  "generate video-extend": { min: 0.50, max: 5.00, unit: "per video" },
  "take extend": { min: 0.50, max: 5.00, unit: "per video" },
  "take edit": { min: 0.50, max: 5.00, unit: "per video" },
  // Submitting charges nothing; the job then runs one operation, at most a video generation.
  "job submit": { min: 0, max: 5.00, unit: "per job" },
  "job retry": { min: 0, max: 5.00, unit: "per job" },
  // Approving queues a job that was waiting for approval; it then runs its one operation.
  "job approve": { min: 0, max: 5.00, unit: "per job" },
  "edit image": { min: 0.05, max: 0.50, unit: "per edit" },
  // Transcription + translation + one TTS call per line.
  "audio dub": { min: 0.05, max: 1.00, unit: "per file" },
  // Very High
  "remix highlights": { min: 0.05, max: 1.00, unit: "per analysis" },
  "remix auto-shorts": { min: 0.10, max: 2.00, unit: "per batch" },
};

function formatCost(min: number, max: number, unit: string): string {
  if (min === 0 && max === 0) return "Free";
  if (min === max) return `~$${min.toFixed(2)} ${unit}`;
  return `~$${min.toFixed(2)}-$${max.toFixed(2)} ${unit}`;
}

// ── New envelope (Issue #33 — 2c) ────────────────────────────────────────
// {
//   "command": "generate image",
//   "dryRun"?: true,
//   "elapsedMs": 1234,
//   "costUsd": 0.04,
//   "costEstimated"?: true,
//   "warnings": [],
//   "data": { ...domain shape... }
// }
//
// Errors still go to stderr via exitWithError(StructuredError) — unchanged.
// `success` / `ok` keys are intentionally omitted: exit code 0 is the UNIX
// success signal. Duplicating it on stdout invites buggy agents that check
// both and can drift when a subprocess wrapper rewrites one of them.

export interface SuccessEnvelopeOptions {
  /** Canonical command name, e.g. "generate image". Matches `vibe schema --list`. */
  command: string;
  /** Domain payload — provider-specific success keys (`provider`, `images`, `outputPath`, etc.). */
  data: Record<string, unknown>;
  /** Wallclock start. Use `Date.now()` at the top of the action handler. */
  startedAt: number;
  /**
   * Actual cost. When omitted, a real run reports what its provider calls
   * were metered to consume, priced from the model catalog (0 when nothing
   * paid ran); a dry run reports the COST_ESTIMATES upper bound.
   */
  costUsd?: number;
  /**
   * The real-run `costUsd` is an estimate (a list-price upper bound or an
   * inferred amount), not consumption times a listed price. Surfaces as
   * `costEstimated: true`; metered costs set it themselves.
   */
  costEstimated?: boolean;
  /** Non-fatal signals (provider fallback, deprecated flag, partial cache miss). */
  warnings?: string[];
  /** Pass-through of `--dry-run` flag — surfaces as a top-level `dryRun: true` in the envelope. */
  dryRun?: boolean;
  /**
   * The caller already printed its own human-readable output (a build plan,
   * a render summary), so human mode adds nothing for this dry run.
   */
  humanRendered?: boolean;
}

/** Look up the upper-bound cost estimate for a command (used by dry-run). */
/**
 * Exported for real-run envelopes that want the same tier bound the dry-run
 * default uses (e.g. `generate video` on providers without an accurate
 * estimator) instead of the misleading non-dry default of 0.
 */
export function lookupCostEstimateUpperBound(command: string): number {
  return COST_ESTIMATES[command]?.max ?? 0;
}

/**
 * Emit a canonical success envelope (#33 — 2c). JSON mode prints the
 * envelope; quiet mode prints a single primary value extracted from
 * `data.outputPath ?? data.output ?? data.path ?? data.url ?? data.id`;
 * human mode prints a summary for dry runs (unless the caller rendered its
 * own) and otherwise nothing — the caller renders human output itself.
 *
 * Canary scope: `generate image` only in 2c-canary. 2c-sweep migrates
 * the rest. Old `outputResult()` remains for the sweep transition.
 */
export function outputSuccess(opts: SuccessEnvelopeOptions): void {
  const elapsedMs = Math.max(0, Date.now() - opts.startedAt);
  const metered =
    opts.costUsd === undefined && !opts.dryRun
      ? actualCostSince(opts.startedAt, lookupCostEstimateUpperBound(opts.command))
      : undefined;
  const costUsd = opts.costUsd ?? metered?.costUsd ?? lookupCostEstimateUpperBound(opts.command);
  const costEstimated = !opts.dryRun && (metered ? metered.estimated : opts.costEstimated === true);
  const warnings = [...(opts.warnings ?? []), ...(metered?.warnings ?? [])];
  const envelope: Record<string, unknown> = {
    command: opts.command,
    ...(opts.dryRun ? { dryRun: true } : {}),
    elapsedMs,
    costUsd,
    ...(costEstimated ? { costEstimated: true } : {}),
    warnings,
    data: opts.data,
  };

  if (isJsonMode()) {
    const fields = process.env.VIBE_OUTPUT_FIELDS;
    if (fields) {
      // --fields filters keys *inside* data, leaving envelope meta
      // (command, elapsedMs, costUsd, warnings, dryRun) intact. This
      // matches the documented `--fields response,model` UX from analyze.*
      // and avoids agents having to write `--fields data` to keep the payload.
      const keys = fields.split(",").map((k) => k.trim());
      const data = opts.data as Record<string, unknown>;
      const filteredData: Record<string, unknown> = {};
      for (const key of keys) {
        if (key in data) filteredData[key] = data[key];
      }
      envelope.data = filteredData;
    }
    writeStdout(JSON.stringify(envelope, null, 2));
    return;
  }

  if (isQuietMode()) {
    const data = opts.data;
    const primary =
      data.outputPath ?? data.output ?? data.path ?? data.url ?? data.id;
    if (primary !== undefined) writeStdout(String(primary));
    return;
  }

  if (opts.dryRun && !opts.humanRendered) {
    printDryRunSummary(opts.command, costUsd, opts.data, warnings);
  }
}

/** Print warnings to stderr in human mode; JSON envelopes carry them instead. */
export function printWarnings(warnings: readonly string[]): void {
  if (isJsonMode()) return;
  for (const warning of warnings) {
    process.stderr.write(`${chalk.yellow(`Warning: ${warning}`)}\n`);
  }
}

function formatDryRunValue(value: unknown): string {
  const text = Array.isArray(value)
    ? value.map((v) => formatDryRunValue(v)).join(", ")
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/**
 * Human-readable dry run: what would run, its estimated cost, and the
 * parameters that were set. Without it a terminal user saw no output at all.
 */
function printDryRunSummary(
  command: string,
  costUsd: number,
  data: Record<string, unknown>,
  warnings: readonly string[]
): void {
  const params =
    data.params && typeof data.params === "object" ? (data.params as Record<string, unknown>) : data;
  const rows: Array<[string, string]> = [
    ["cost", costUsd > 0 ? `up to $${costUsd.toFixed(2)} (estimate)` : "free"],
  ];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    rows.push([key, formatDryRunValue(value)]);
  }
  const width = Math.max(...rows.map(([key]) => key.length));
  console.log();
  console.log(`${chalk.bold.cyan(`Dry run: vibe ${command}`)} ${chalk.dim("(nothing was sent)")}`);
  for (const [key, value] of rows) {
    console.log(`  ${chalk.dim(key.padEnd(width))}  ${value}`);
  }
  printWarnings(warnings);
  console.log(chalk.dim("  Run again without --dry-run to execute."));
  console.log();
}

/** Output result - JSON mode outputs JSON, quiet mode outputs primary value only */
export function outputResult(result: Record<string, unknown>): void {
  // Inject cost estimate for dry-run results
  if (result.dryRun && result.command && typeof result.command === "string") {
    const cost = COST_ESTIMATES[result.command as string];
    if (cost) {
      result.estimatedCost = formatCost(cost.min, cost.max, cost.unit);
    }
  }
  if (isJsonMode()) {
    // Apply --fields filtering if specified
    const fields = process.env.VIBE_OUTPUT_FIELDS;
    if (fields) {
      const keys = fields.split(",").map((k) => k.trim());
      const filtered: Record<string, unknown> = {};
      for (const key of keys) {
        if (key in result) filtered[key] = result[key];
      }
      // Always include success
      if ("success" in result) filtered.success = result.success;
      writeStdout(JSON.stringify(filtered, null, 2));
    } else {
      writeStdout(JSON.stringify(result, null, 2));
    }
  } else if (isQuietMode()) {
    // In quiet mode, output the primary value only (path, url, or id)
    const primary = result.output ?? result.path ?? result.url ?? result.id ?? result.result;
    if (primary !== undefined) writeStdout(String(primary));
  }
}

/** Wrap console output - suppressed in JSON/quiet mode */
export function log(...args: unknown[]): void {
  if (!isJsonMode() && !isQuietMode()) {
    console.log(...args);
  }
}

/** Create a spinner that is silent in JSON/quiet mode */
export function spinner(text: string): ReturnType<typeof ora> {
  if (isJsonMode() || isQuietMode()) {
    return ora({ text, isSilent: true });
  }
  const created = ora(text);
  liveSpinners.add(created);
  return created;
}

/**
 * Emit a one-line deprecation notice on stderr.
 *
 * Suppressed in JSON/quiet mode and when stderr is not a TTY (CI logs,
 * piped scripts) so it never breaks machine-readable output. Each
 * (oldName, newName) pair fires at most once per process so a script
 * looping over a deprecated alias doesn't spam.
 *
 * @param oldName  The deprecated name the user invoked (e.g. "pipeline").
 * @param newName  The replacement (e.g. "remix").
 * @param removeIn Version where the alias will be removed (e.g. "v1.0").
 */
const _seenDeprecations = new Set<string>();
export function emitDeprecationWarning(oldName: string, newName: string, removeIn: string): void {
  if (isJsonMode() || isQuietMode()) return;
  if (!process.stderr.isTTY) return;
  const key = `${oldName}→${newName}`;
  if (_seenDeprecations.has(key)) return;
  _seenDeprecations.add(key);
  process.stderr.write(
    chalk.yellow(`[deprecated] '${oldName}' is deprecated; use '${newName}' instead. Alias will be removed in ${removeIn}.`) + "\n",
  );
}

/** Test-only: reset deduplication memory between cases. */
export function _resetDeprecationMemoryForTesting(): void {
  _seenDeprecations.clear();
}

/** Output an error - always outputs (JSON mode writes to stdout as JSON) */
export function outputError(error: string, details?: Record<string, unknown>): void {
  if (isJsonMode()) {
    console.error(JSON.stringify({ success: false, error, ...details }, null, 2));
  } else {
    console.error(error);
  }
}
