/**
 * The execution policy: one document per runtime state directory
 * (`<stateDir>/policy.json`) that says which operations, providers and
 * models may run, whether only local work may run, how unpriced work is
 * handled, when a request needs approval, and the shared spend limit.
 *
 * A missing file means no restrictions. A file that cannot be read or does
 * not match the schema is a `POLICY_INVALID` failure, never a silent
 * fallback to "no policy". The file is written only through `writePolicy`
 * (the CLI), atomically at mode 0600.
 *
 * `evaluatePolicy` is the one decision function. It is pure: it decides
 * on the request and its estimate alone. Whether the estimate fits the
 * remaining budget is decided by the job store, which holds the ledger.
 */

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { z } from "zod";

import { failureFromError, policyError, type StructuredError } from "../commands/output.js";
import { OPERATION_IDS, type Location } from "../execution/contract.js";
import { checkStateDir, policyPath } from "../jobs/paths.js";
import type { CostEstimate, PolicyDecision } from "./accounting.js";
import { MoneyFormatError, compare, isUsdString, parseUsd, type Usd } from "./money.js";

const usdString = z
  .string()
  .refine(isUsdString, { message: "must be a non-negative decimal string with at most 6 decimals, such as \"10.00\"" });

const nonEmptyList = <T extends z.ZodTypeAny>(item: T) => z.array(item).min(1);

export const policySchema = z
  .object({
    /** Providers that may run. The mock provider counts as a provider. */
    allowedProviders: nonEmptyList(z.string().min(1)).optional(),
    /** Catalog model ids that may run. */
    allowedModels: nonEmptyList(z.string().min(1)).optional(),
    /** Operations that may run. */
    allowedOperations: nonEmptyList(z.enum(OPERATION_IDS)).optional(),
    /** The shared spend limit of the state directory, decimal-string USD. */
    maxSpendUsd: usdString.optional(),
    /** The most attempts one job may make, the first included. */
    maxAttempts: z.number().int().min(1).optional(),
    /** The longest one job may run, in seconds. */
    maxDurationSeconds: z.number().int().min(1).optional(),
    /** Only local operations and the mock provider may run. */
    localOnly: z.boolean().optional(),
    /** What to do with a request that has no known price. Default `deny` when `maxSpendUsd` is set, else `allow`. */
    unknownCost: z.enum(["allow", "approve", "deny"]).optional(),
    /** Requests estimated above this amount wait for approval, decimal-string USD. */
    approvalThresholdUsd: usdString.optional(),
  })
  .strict();

export type ExecutionPolicy = z.infer<typeof policySchema>;

export type PolicyResult<T> = ({ ok: true } & T) | { ok: false; failure: StructuredError };

function invalid(path: string, reason: string, issues?: string[]): { ok: false; failure: StructuredError } {
  return {
    ok: false,
    failure: policyError(
      "POLICY_INVALID",
      `The policy file ${path} ${reason}; nothing that needs the policy runs until it is fixed.`,
      "Fix the file, or replace it with 'vibe policy set'.",
      { path, ...(issues ? { issues } : {}) },
    ),
  };
}

function describeIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(document)"}: ${issue.message}`);
}

/**
 * Read the policy of `stateDir`. A missing directory or file is `policy:
 * null` (no restrictions). The directory is checked, not repaired (see
 * `checkStateDir`). The file must be a regular file of this user that no one
 * else can write, valid JSON, and match the schema; anything else is
 * `POLICY_INVALID`.
 */
export function loadPolicy(stateDir: string): PolicyResult<{ policy: ExecutionPolicy | null }> {
  try {
    checkStateDir(stateDir);
  } catch (error) {
    return { ok: false, failure: failureFromError(error) };
  }
  const path = policyPath(stateDir);
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, policy: null };
    return invalid(path, `cannot be read (${(error as Error).message})`);
  }
  if (!info.isFile()) return invalid(path, info.isSymbolicLink() ? "is a symlink" : "is not a regular file");
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) return invalid(path, `belongs to another user (uid ${info.uid})`);
  if ((info.mode & 0o022) !== 0) return invalid(path, "is writable by other users");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    return invalid(path, `is not valid JSON (${(error as Error).message})`);
  }
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) return invalid(path, "does not match the policy schema", describeIssues(parsed.error));
  return { ok: true, policy: parsed.data };
}

/**
 * Validate `doc` and write it as the policy of `stateDir`, replacing any
 * previous one atomically: a temp file at mode 0600 beside it, fsync,
 * rename, fsync the directory. The directory is created owner-only (0700)
 * when missing. An invalid document is refused with `POLICY_INVALID` and
 * nothing is written.
 */
export function writePolicy(stateDir: string, doc: unknown): PolicyResult<{ policy: ExecutionPolicy; path: string }> {
  const path = policyPath(stateDir);
  const parsed = policySchema.safeParse(doc);
  if (!parsed.success) {
    return {
      ok: false,
      failure: policyError("POLICY_INVALID", "The policy does not match the policy schema; nothing was written.", "Run 'vibe schema policy.set' for the accepted fields.", {
        path,
        issues: describeIssues(parsed.error),
      }),
    };
  }
  try {
    checkStateDir(stateDir, { repair: true });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    checkStateDir(stateDir, { repair: true });
    const temp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const fd = openSync(temp, "wx", 0o600);
    try {
      const data = Buffer.from(`${JSON.stringify(parsed.data, null, 2)}\n`, "utf-8");
      let written = 0;
      while (written < data.length) written += writeSync(fd, data, written, data.length - written);
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      rmSync(temp, { force: true });
      throw error;
    }
    closeSync(fd);
    renameSync(temp, path);
    fsyncDirectory(stateDir);
  } catch (error) {
    return { ok: false, failure: failureFromError(error, "Writing the policy failed", { fallback: "general" }) };
  }
  return { ok: true, policy: parsed.data, path };
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Best effort: some platforms cannot fsync a directory.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The rules `evaluatePolicy` applies, in the order it applies them. */
export const POLICY_RULES = [
  "allowed_operations",
  "allowed_providers",
  "allowed_models",
  "local_only",
  "max_attempts",
  "unknown_cost",
  "approval_threshold",
] as const;

export type PolicyRule = (typeof POLICY_RULES)[number];

export interface PolicyRequest {
  operation: string;
  /** Null for an operation that runs without a provider. */
  provider: string | null;
  /** The resolved catalog model id; null for the mock provider and local operations. */
  model: string | null;
  location: Location;
  /** True for the built-in deterministic provider that calls nothing. */
  mock: boolean;
  estimate: CostEstimate;
  /** The number of the attempt about to start, the first being 1. Omitted when not counting attempts. */
  attempts?: number;
}

/** The effective handling of unpriced requests: explicit, else `deny` under a spend limit, else `allow`. */
export function unknownCostMode(policy: ExecutionPolicy): "allow" | "approve" | "deny" {
  return policy.unknownCost ?? (policy.maxSpendUsd !== undefined ? "deny" : "allow");
}

/** True when the request runs locally: a local operation or the mock provider. Such requests cost exactly zero. */
export function isLocalRequest(request: Pick<PolicyRequest, "location" | "mock">): boolean {
  return request.mock || request.location === "local";
}

/** The estimate as micro-dollars, or null when it is unknown or unreadable. */
function estimateAmount(estimate: CostEstimate): Usd | null {
  if (estimate.status !== "estimated" || estimate.usd === undefined) return null;
  try {
    return parseUsd(estimate.usd);
  } catch (error) {
    if (error instanceof MoneyFormatError) return null;
    throw error;
  }
}

const CHANGE_POLICY = "Change the request, or change the policy with 'vibe policy set'.";

function denied(rule: PolicyRule, message: string, request: PolicyRequest, extra: Record<string, unknown> = {}): { ok: false; failure: StructuredError } {
  return {
    ok: false,
    failure: policyError("POLICY_DENIED", message, CHANGE_POLICY, {
      rule,
      operation: request.operation,
      provider: request.provider,
      model: request.model,
      ...extra,
    }),
  };
}

/**
 * Decide on one request. Returns `allowed` or `approval_required` with the
 * rules evaluated, or a `POLICY_DENIED` failure whose `data.rule` names the
 * rule that refused (`allowed_operations`, `allowed_providers`,
 * `allowed_models`, `local_only`, `max_attempts`, `unknown_cost`). With no
 * policy every request is allowed.
 *
 * A local operation or the mock provider counts as local and costs exactly
 * zero whatever estimate is passed. An unpriced remote request follows
 * `unknownCost`; a priced one above `approvalThresholdUsd` requires
 * approval. Whether the estimate fits the remaining budget is not decided
 * here: the store decides it against the ledger.
 */
export function evaluatePolicy(policy: ExecutionPolicy | null, request: PolicyRequest): PolicyResult<{ decision: PolicyDecision }> {
  const rules: PolicyRule[] = [];
  if (!policy) return { ok: true, decision: { outcome: "allowed", rules } };

  if (policy.allowedOperations) {
    rules.push("allowed_operations");
    if (!(policy.allowedOperations as readonly string[]).includes(request.operation)) {
      return denied("allowed_operations", `The policy does not allow the operation ${request.operation}.`, request, {
        allowed: policy.allowedOperations,
      });
    }
  }

  if (policy.allowedProviders && request.provider !== null) {
    rules.push("allowed_providers");
    if (!policy.allowedProviders.includes(request.provider)) {
      return denied("allowed_providers", `The policy does not allow the provider ${request.provider} for ${request.operation}.`, request, {
        allowed: policy.allowedProviders,
      });
    }
  }

  const local = isLocalRequest(request);

  if (policy.allowedModels && (request.model !== null || !local)) {
    rules.push("allowed_models");
    if (request.model === null || !policy.allowedModels.includes(request.model)) {
      const what = request.model === null ? "a request whose model is not known" : `the model ${request.model}`;
      return denied("allowed_models", `The policy does not allow ${what} for ${request.operation}.`, request, {
        allowed: policy.allowedModels,
      });
    }
  }

  if (policy.localOnly) {
    rules.push("local_only");
    if (!local) {
      return denied(
        "local_only",
        `The policy allows only local work; ${request.operation} with ${request.provider ?? "its provider"} runs remotely.`,
        request,
      );
    }
  }

  if (policy.maxAttempts !== undefined && request.attempts !== undefined) {
    rules.push("max_attempts");
    if (request.attempts > policy.maxAttempts) {
      return denied(
        "max_attempts",
        `The policy allows at most ${policy.maxAttempts} attempt(s) per job; this would be attempt ${request.attempts}.`,
        request,
        { maxAttempts: policy.maxAttempts, attempts: request.attempts },
      );
    }
  }

  // Local work costs exactly zero: no unknown cost, nothing above a threshold.
  if (local) return { ok: true, decision: { outcome: "allowed", rules } };

  const amount = estimateAmount(request.estimate);
  if (amount === null) {
    const mode = unknownCostMode(policy);
    rules.push("unknown_cost");
    if (mode === "deny") {
      return denied(
        "unknown_cost",
        `The cost of ${request.operation} with ${request.provider ?? "its provider"} is unknown, and the policy refuses unpriced work.`,
        request,
        { unknownCost: mode },
      );
    }
    return { ok: true, decision: { outcome: mode === "approve" ? "approval_required" : "allowed", rules } };
  }

  if (policy.approvalThresholdUsd !== undefined) {
    rules.push("approval_threshold");
    if (compare(amount, parseUsd(policy.approvalThresholdUsd)) > 0) {
      return { ok: true, decision: { outcome: "approval_required", rules } };
    }
  }

  return { ok: true, decision: { outcome: "allowed", rules } };
}
