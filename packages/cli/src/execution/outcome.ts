/**
 * Outcome contracts: what a caller requires of the artifact, not only of
 * the provider call.
 *
 * A request may carry an `outcome` member: requirements the output must
 * meet (format, resolution, aspect ratio, a duration range, audio present
 * or absent, how many artifacts), how many attempts a durable job may make
 * to meet them, the most all attempts together may cost, and an optional
 * semantic evaluator. A request without it runs and is receipted exactly
 * as before.
 *
 * `parseOutcome` is the one check of the member, written like
 * `parseRouting`: every surface (CLI, MCP, HTTP, jobs, workflows) reaches
 * it through `checkRequest`, so a malformed contract is the same usage
 * error everywhere, before anything runs. It refuses a requirement the
 * operation's output cannot have (a duration or an audio track on an
 * image, any requirement on an operation that writes no file).
 *
 * After an attempt, outcome-validate.ts measures the artifact against the
 * contract and semantic.ts may run an evaluator; the receipt's `outcome`
 * section records both, with the evidence of every attempt.
 */

import { policyError, usageError, type StructuredError } from "../commands/output.js";
import { compare, isUsdString, parseUsd } from "../policy/money.js";
import type { CostEstimate } from "../policy/accounting.js";
import { MAX_STEP_ATTEMPTS } from "../workflow/types.js";
import type { Artifact, CapabilityDescriptor, CostBasis, OperationId } from "./contract.js";
import { getCapability } from "./capabilities.js";
import { semanticEvaluatorNames, hasSemanticEvaluator, type SemanticRecord } from "./semantic.js";

/** The members of a request's `outcome` object. */
export const OUTCOME_MEMBERS = ["requirements", "attempts", "maxSpendUsd", "semantic"] as const;
/** The members of `outcome.requirements`. */
export const REQUIREMENT_MEMBERS = ["format", "resolution", "aspectRatio", "durationSeconds", "audio", "artifactCount"] as const;
/** The largest `requirements.artifactCount` a contract may ask for. */
export const MAX_ARTIFACT_COUNT = 100;
/** The most attempts a contract may allow: the same cap as a workflow step's retries. */
export const MAX_OUTCOME_ATTEMPTS = MAX_STEP_ATTEMPTS;

export type AudioRequirement = "required" | "absent";

/** What the output must be. Every member is optional; each one given is checked against ffprobe's measurements. */
export interface OutcomeRequirements {
  /** The MIME type the output's bytes must be, e.g. `video/mp4`; one of the operation's output media types. */
  format?: string;
  /** The exact pixel size of the output. */
  resolution?: { width: number; height: number };
  /** Width to height, e.g. `16:9`, within a fixed tolerance (outcome-validate.ts). */
  aspectRatio?: string;
  /** The output's duration in seconds, an inclusive range with a fixed tolerance (outcome-validate.ts). */
  durationSeconds?: { min?: number; max?: number };
  /** Whether the output must have an audio stream, or must have none. */
  audio?: AudioRequirement;
  /** How many output artifacts the run must deliver. */
  artifactCount?: number;
}

/** A request's outcome contract, as asked. */
export interface OutcomeContract {
  requirements?: OutcomeRequirements;
  /** How many attempts a durable job may make to meet the requirements. Default 1. */
  attempts?: { max: number };
  /** The most every attempt together may cost, decimal-string USD. */
  maxSpendUsd?: string;
  /** The semantic evaluator to run once the deterministic verdicts pass; none by default. */
  semantic?: { evaluator: string };
}

/** The attempts a contract allows: its `attempts.max`, else 1. */
export function attemptLimit(contract: OutcomeContract): number {
  return contract.attempts?.max ?? 1;
}

// ── the receipt's outcome section ──────────────────────────────────────────

export type VerdictStatus = "passed" | "failed" | "skipped";

/** One measured check of a verdict: what was required and what was found, both as text. */
export interface OutcomeCheck {
  name: string;
  status: "passed" | "failed";
  expected: string;
  actual: string;
}

export interface OutcomeVerdict {
  status: VerdictStatus;
  /** Why the verdict was skipped, or what failed. */
  reason?: string;
  checks: OutcomeCheck[];
}

/** The four deterministic verdicts of one attempt, always in this order. */
export interface OutcomeVerdicts {
  /** Did the run (the provider call, the FFmpeg step) succeed. */
  execution: OutcomeVerdict;
  /** Is every output a whole, decodable media file. */
  integrity: OutcomeVerdict;
  /** The existing technical validation: the bytes are the promised type and the requested size. */
  technical: OutcomeVerdict;
  /** Does every output meet each requirement of the contract. */
  compliance: OutcomeVerdict;
}

export const VERDICT_ORDER = ["execution", "integrity", "technical", "compliance"] as const;

/** Why an execution under an outcome contract stopped making attempts. */
export const STOP_REASONS = ["outcome_met", "attempts_exhausted", "budget_exhausted", "not_retryable", "stalled", "approval_rejected"] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** What one attempt cost, as the receipt's accounting reads it: decimal-string USD, absent when unknown. */
export interface AttemptCost {
  status: "confirmed" | "committed" | "unknown";
  usd?: string;
  basis: CostBasis;
}

/** The evidence of one attempt: what ran, what it wrote, what it cost, and how it was judged. */
export interface AttemptEvidence {
  /** 1 for the first attempt. */
  attempt: number;
  provider: string | null;
  model: string | null;
  outputs: Artifact[];
  cost: AttemptCost;
  verdicts: OutcomeVerdicts;
  semantic: SemanticRecord;
  error?: { code: string; message: string; kind?: string };
}

/** The detail of a stop reason: the failure kind, or the estimate and what remained of the budget. */
export interface StopDetail {
  message?: string;
  kind?: string;
  estimateUsd?: string;
  remainingUsd?: string;
}

/** The receipt's outcome section: the contract, the last attempt's verdicts, and every attempt's evidence. */
export interface ReceiptOutcome {
  contract: OutcomeContract;
  verdicts: OutcomeVerdicts;
  semantic: SemanticRecord;
  attempts: AttemptEvidence[];
  /** How many times the provider (or the local step) was asked to run. */
  submissions: number;
  stopReason: StopReason;
  stopDetail?: StopDetail;
}

// ── parsing ────────────────────────────────────────────────────────────────

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isPositiveInteger = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;
const isNonNegativeNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** `W:H` with positive integers. */
const ASPECT_PATTERN = /^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})$/;

/** The width and height of an aspect ratio such as `16:9`. */
export function parseAspectRatio(value: string): { width: number; height: number } | undefined {
  const match = ASPECT_PATTERN.exec(value);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : undefined;
}

type OutputKinds = { image: boolean; video: boolean; audio: boolean };

function outputKinds(types: readonly string[]): OutputKinds {
  return {
    image: types.some((type) => type.startsWith("image/")),
    video: types.some((type) => type.startsWith("video/")),
    audio: types.some((type) => type.startsWith("audio/")),
  };
}

/**
 * Parse a request's `outcome` member for `operation`: an object of the
 * known members, requirements the operation's output can have, an attempt
 * limit of 1 to MAX_OUTCOME_ATTEMPTS, a decimal-string spend limit and a
 * registered semantic evaluator. Anything else is a usage error. The
 * contract comes back as asked (no defaults filled in).
 */
export function parseOutcome(
  value: unknown,
  operation: OperationId | Pick<CapabilityDescriptor, "operation" | "outputMediaTypes">,
): { outcome: OutcomeContract } | { failure: StructuredError } {
  const descriptor = typeof operation === "string" ? getCapability(operation) : operation;
  const members = `Its members are ${OUTCOME_MEMBERS.join(", ")}.`;
  const refuse = (message: string, suggestion = members) => ({ failure: usageError(message, suggestion) });
  if (!descriptor) return refuse(`outcome cannot apply to the unknown operation "${String(operation)}".`);
  if (!isObject(value)) return refuse("outcome must be a JSON object.");
  for (const name of Object.keys(value)) {
    if (!(OUTCOME_MEMBERS as readonly string[]).includes(name)) return refuse(`outcome has an unknown member "${name}".`);
  }
  const outcome: OutcomeContract = {};

  if (value.requirements !== undefined) {
    const parsed = parseRequirements(value.requirements, descriptor);
    if ("failure" in parsed) return parsed;
    outcome.requirements = parsed.requirements;
  }
  if (value.attempts !== undefined) {
    const attempts = value.attempts;
    if (!isObject(attempts) || Object.keys(attempts).some((name) => name !== "max") || !isPositiveInteger(attempts.max) || attempts.max > MAX_OUTCOME_ATTEMPTS) {
      return refuse(`outcome.attempts must be { "max": 1 to ${MAX_OUTCOME_ATTEMPTS} }.`, "Attempts beyond the first run only in a durable job: vibe job submit.");
    }
    outcome.attempts = { max: attempts.max };
  }
  if (value.maxSpendUsd !== undefined) {
    if (!isUsdString(value.maxSpendUsd)) {
      return refuse('outcome.maxSpendUsd must be a non-negative decimal string of USD with at most 6 decimals, such as "0.50".');
    }
    outcome.maxSpendUsd = value.maxSpendUsd;
  }
  if (value.semantic !== undefined) {
    const semantic = value.semantic;
    const known = `Known evaluators: ${semanticEvaluatorNames().join(", ")}.`;
    if (!isObject(semantic) || Object.keys(semantic).some((name) => name !== "evaluator") || typeof semantic.evaluator !== "string" || semantic.evaluator.length === 0) {
      return refuse('outcome.semantic must be { "evaluator": "<name>" }.', known);
    }
    if (!hasSemanticEvaluator(semantic.evaluator)) return refuse(`outcome.semantic.evaluator "${semantic.evaluator}" is not a known evaluator.`, known);
    outcome.semantic = { evaluator: semantic.evaluator };
  }
  return { outcome };
}

function parseRequirements(
  value: unknown,
  descriptor: Pick<CapabilityDescriptor, "operation" | "outputMediaTypes">,
): { requirements: OutcomeRequirements } | { failure: StructuredError } {
  const operation = descriptor.operation;
  const members = `Its members are ${REQUIREMENT_MEMBERS.join(", ")}.`;
  const refuse = (message: string, suggestion = members) => ({ failure: usageError(message, suggestion) });
  if (!isObject(value)) return refuse("outcome.requirements must be a JSON object.");
  for (const name of Object.keys(value)) {
    if (!(REQUIREMENT_MEMBERS as readonly string[]).includes(name)) return refuse(`outcome.requirements has an unknown member "${name}".`);
  }
  const outputs = descriptor.outputMediaTypes;
  if (outputs.length === 0 && Object.keys(value).length > 0) {
    return refuse(`${operation} writes no output file, so outcome.requirements cannot apply to it.`, "Drop outcome.requirements.");
  }
  const requirements: OutcomeRequirements = {};

  if (value.format !== undefined) {
    if (typeof value.format !== "string" || !outputs.includes(value.format)) {
      return refuse(`outcome.requirements.format of ${operation} must be one of: ${outputs.join(", ")}; got ${JSON.stringify(value.format)}.`, "The format is the output's MIME type, read from its bytes.");
    }
    requirements.format = value.format;
  }
  // A format narrows what the output can be: a still image has no duration and no audio.
  const kinds = outputKinds(requirements.format !== undefined ? [requirements.format] : outputs);
  const cannot = (member: string, what: string) =>
    refuse(`outcome.requirements.${member} cannot apply to ${operation}${requirements.format !== undefined ? ` writing ${requirements.format}` : ""}: its output has no ${what}.`, `Drop ${member}.`);

  if (value.resolution !== undefined) {
    const resolution = value.resolution;
    if (!isObject(resolution) || Object.keys(resolution).some((name) => name !== "width" && name !== "height") || !isPositiveInteger(resolution.width) || !isPositiveInteger(resolution.height)) {
      return refuse('outcome.requirements.resolution must be { "width": <pixels>, "height": <pixels> }, each a positive integer.');
    }
    if (!kinds.image && !kinds.video) return cannot("resolution", "picture");
    requirements.resolution = { width: resolution.width, height: resolution.height };
  }
  if (value.aspectRatio !== undefined) {
    if (typeof value.aspectRatio !== "string" || !parseAspectRatio(value.aspectRatio)) {
      return refuse('outcome.requirements.aspectRatio must be "W:H" with positive integers, such as "16:9".');
    }
    if (!kinds.image && !kinds.video) return cannot("aspectRatio", "picture");
    requirements.aspectRatio = value.aspectRatio;
  }
  if (value.durationSeconds !== undefined) {
    const duration = value.durationSeconds;
    if (!isObject(duration) || Object.keys(duration).some((name) => name !== "min" && name !== "max") || Object.keys(duration).length === 0) {
      return refuse('outcome.requirements.durationSeconds must be { "min"?: <seconds>, "max"?: <seconds> } with at least one of them.');
    }
    if ((duration.min !== undefined && !isNonNegativeNumber(duration.min)) || (duration.max !== undefined && !isNonNegativeNumber(duration.max))) {
      return refuse("outcome.requirements.durationSeconds min and max must be non-negative numbers of seconds.");
    }
    if (duration.min !== undefined && duration.max !== undefined && (duration.min as number) > (duration.max as number)) {
      return refuse(`outcome.requirements.durationSeconds min (${String(duration.min)}) is above its max (${String(duration.max)}).`);
    }
    if (!kinds.video && !kinds.audio) return cannot("durationSeconds", "duration");
    requirements.durationSeconds = {
      ...(duration.min !== undefined ? { min: duration.min as number } : {}),
      ...(duration.max !== undefined ? { max: duration.max as number } : {}),
    };
  }
  if (value.audio !== undefined) {
    if (value.audio !== "required" && value.audio !== "absent") {
      return refuse(`outcome.requirements.audio must be "required" or "absent"; got ${JSON.stringify(value.audio)}.`);
    }
    if (!kinds.video && !kinds.audio) return cannot("audio", "audio track");
    requirements.audio = value.audio;
  }
  if (value.artifactCount !== undefined) {
    if (!isPositiveInteger(value.artifactCount) || value.artifactCount > MAX_ARTIFACT_COUNT) {
      return refuse(`outcome.requirements.artifactCount must be an integer from 1 to ${MAX_ARTIFACT_COUNT}.`);
    }
    requirements.artifactCount = value.artifactCount;
  }
  return { requirements };
}

/**
 * The refusal of a first attempt the contract's spend limit cannot cover:
 * its estimate is above `maxSpendUsd`, or it has no price to hold against
 * the limit. Undefined when the contract sets no limit or the estimate fits.
 */
export function outcomeSpendRefusal(operation: string, contract: OutcomeContract, estimate: CostEstimate): StructuredError | undefined {
  if (contract.maxSpendUsd === undefined) return undefined;
  const data = { rule: "outcome_max_spend", operation, maxSpendUsd: contract.maxSpendUsd, estimate };
  if (estimate.status !== "estimated" || estimate.usd === undefined) {
    return policyError(
      "POLICY_DENIED",
      `${operation} has no price to hold against outcome.maxSpendUsd (${contract.maxSpendUsd}); nothing ran.`,
      "Drop outcome.maxSpendUsd, or choose a provider and model the catalog prices.",
      { ...data, rule: "outcome_unknown_cost" },
    );
  }
  if (compare(parseUsd(estimate.usd), parseUsd(contract.maxSpendUsd)) <= 0) return undefined;
  return policyError(
    "POLICY_DENIED",
    `The first attempt of ${operation} is estimated at $${estimate.usd}, above outcome.maxSpendUsd ($${contract.maxSpendUsd}); nothing ran.`,
    "Raise outcome.maxSpendUsd, or choose a cheaper provider or model.",
    { ...data, estimateUsd: estimate.usd },
  );
}

/**
 * A request's `outcome` member as a surface (the HTTP routes, the
 * runtime's wire `submit`) hands it on: nothing when it is absent, the
 * parsed contract (or its usage error) for an operation the contract
 * knows, and the value as given for one it does not, so the contract
 * refuses the unknown operation first, as it does for the CLI and the
 * MCP tools.
 */
export function outcomeOfRequest(value: unknown, operation: string): { outcome?: OutcomeContract } | { failure: StructuredError } {
  if (value === undefined) return {};
  if (!getCapability(operation)) return { outcome: value as OutcomeContract };
  return parseOutcome(value, operation as OperationId);
}
