/**
 * Routing: which provider runs a request, decided once, deterministically,
 * and explained.
 *
 * A request may name a provider (and model). It is then honoured or refused
 * with a reason, never replaced. A request that names none may carry a
 * `routing` member: a selection policy (`cheapest`, or a `preference` order),
 * an execution placement (`local_only`, `cloud_only`, `prefer_local`,
 * `prefer_cloud`, `any`) and a maximum cost. A request with neither keeps
 * the provider the resolver has always picked for it (`default`).
 *
 * `decideRouting` is pure. Its caller (execution/execute.ts, the one shared
 * assess step) checks each candidate with what already exists (the target
 * resolution against the descriptor and the catalog, the workspace key, the
 * FFmpeg gate, `estimateFor`, `evaluatePolicy`) and hands the findings here;
 * this module adds only the routing rules: who was asked for, placement,
 * the maximum cost, and the selection rule. It holds no provider list, no
 * model id and no price, and no rule here claims anything about quality.
 *
 * The same inputs give a deep-equal decision: candidates keep the
 * descriptor's order, ties go to that order, and the decision carries no
 * timestamp or id.
 */

import { usageError, type StructuredError } from "../commands/output.js";
import type { CostEstimate } from "../policy/accounting.js";
import { compare, isUsdString, parseUsd } from "../policy/money.js";
import type { Location, OperationId } from "./contract.js";

/** The version of the routing decision's shape. */
export const ROUTING_DECISION_VERSION = "1";

/** The selection policies a request may state. */
export const ROUTING_POLICIES = ["cheapest", "preference"] as const;
export type RoutingPolicy = (typeof ROUTING_POLICIES)[number];

/** Where a request may run. */
export const PLACEMENTS = ["local_only", "cloud_only", "prefer_local", "prefer_cloud", "any"] as const;
export type Placement = (typeof PLACEMENTS)[number];

/** The members of a request's `routing` object. */
export const ROUTING_MEMBERS = ["policy", "prefer", "execution", "maxCostUsd"] as const;

/** What a request asks of routing. Every member is optional; `prefer` without `policy` means `preference`. */
export interface RoutingRequest {
  policy?: RoutingPolicy;
  /** Provider ids, most preferred first. */
  prefer?: string[];
  execution?: Placement;
  /** The most one run may cost, decimal-string USD. A candidate priced above it, or not priced, is not eligible. */
  maxCostUsd?: string;
}

/** How the winner was chosen: the provider the request named, the resolver's default, or the stated policy. */
export type DecisionPolicy = "explicit" | "default" | RoutingPolicy;

/** Why a candidate is or is not eligible. */
export const ROUTING_REASON_CODES = [
  "eligible",
  "named_only",
  "not_requested",
  "failed_attempt",
  "not_listed",
  "unsupported_parameter",
  "unknown_model",
  "retired_model",
  "unsupported_request",
  "missing_key",
  "backend_unavailable",
  "placement",
  "policy",
  "unknown_cost",
  "over_max_cost",
] as const;
export type RoutingReasonCode = (typeof ROUTING_REASON_CODES)[number];

export interface RoutingReason {
  code: RoutingReasonCode;
  message: string;
  /** The policy rule that refused the candidate, for `policy`. */
  rule?: string;
}

/** The codes of a candidate that cannot serve the request as asked, whatever the placement. */
const RESOLUTION_CODES: ReadonlySet<RoutingReasonCode> = new Set(["not_listed", "unsupported_parameter", "unknown_model", "retired_model"]);

/** The codes only a request's routing constraints produce. */
export const ROUTING_ONLY_CODES: ReadonlySet<RoutingReasonCode> = new Set(["placement", "unknown_cost", "over_max_cost", "failed_attempt"]);

/** One candidate in a routing decision. */
export interface RoutingCandidate {
  /** Null for a local operation that runs without a provider. */
  provider: string | null;
  model: string | null;
  location: Location;
  /** What the candidate is expected to cost; null when it was not priced (not asked for, or not resolvable). */
  estimate: CostEstimate | null;
  eligible: boolean;
  reason: RoutingReason;
}

/** The effective placement: `none` when the request asks for cloud only and the policy allows only local work. */
export type EffectivePlacement = Placement | "none";

/** The routing decision: every candidate with its reason, the winner, and the rule that chose it. */
export interface RoutingDecision {
  version: typeof ROUTING_DECISION_VERSION;
  operation: OperationId;
  requested: { provider: string | null; model: string | null };
  policy: DecisionPolicy;
  prefer?: string[];
  placement: { requested: Placement | null; policyLocalOnly: boolean; effective: EffectivePlacement };
  maxCostUsd?: string;
  /** In the capability descriptor's order. */
  candidates: RoutingCandidate[];
  winner: { provider: string | null; model: string | null; location: Location } | null;
  /** The rule that chose the winner, or why there is none, in words. */
  rule: string;
  /** Set under prefer_local / prefer_cloud: true when the preferred side had no eligible candidate and the other side's was used. */
  placementFallback?: boolean;
  /** Set on a durable job: each retryable failure and whether the job moved to the next candidate, in order. */
  fallback?: RoutingFallbackStep[];
}

/** Why a job did not move to the next candidate after a retryable failure. */
export const FALLBACK_REFUSALS = ["budget", "no_candidate", "outcome_unknown"] as const;
export type FallbackRefusal = (typeof FALLBACK_REFUSALS)[number];

/**
 * One retryable failure of a routed job's attempt and what followed: the
 * job moved to the next eligible candidate (`taken`), or it did not
 * (`refused`): the remaining budget does not cover the candidate's
 * estimate (`budget`), no candidate is left (`no_candidate`), or the
 * provider may have run and billed the attempt (`outcome_unknown`), so no
 * second paid request is made on the job's own.
 */
export interface RoutingFallbackStep {
  /** The attempt that failed. */
  attempt: number;
  /** The provider the attempt failed on. */
  from: string;
  /** The candidate the job moved to, or would have; null when there is none. */
  to: string | null;
  /** The ProviderError kind of the failure. */
  kind: string;
  outcome: "taken" | "refused";
  reason?: FallbackRefusal;
  /** The candidate's estimate, decimal-string USD, when it was priced. */
  estimateUsd?: string;
  /** For `budget`: what was left of the budget the candidate's estimate did not fit in, decimal-string USD. */
  remainingUsd?: string;
}

/**
 * Parse a request's `routing` member: an object of the known members, a
 * known policy and placement, a list of provider ids, and a decimal-string
 * maximum cost. Anything else is a usage error.
 */
export function parseRouting(value: unknown): { routing: RoutingRequest } | { failure: StructuredError } {
  const members = `Its members are ${ROUTING_MEMBERS.join(", ")}.`;
  const refuse = (message: string, suggestion = members) => ({ failure: usageError(message, suggestion) });
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse("routing must be a JSON object.");
  const raw = value as Record<string, unknown>;
  for (const name of Object.keys(raw)) {
    if (!(ROUTING_MEMBERS as readonly string[]).includes(name)) return refuse(`routing has an unknown member "${name}".`);
  }
  const routing: RoutingRequest = {};
  if (raw.policy !== undefined) {
    if (!(ROUTING_POLICIES as readonly unknown[]).includes(raw.policy)) {
      return refuse(`routing.policy must be one of: ${ROUTING_POLICIES.join(", ")}; got ${JSON.stringify(raw.policy)}.`);
    }
    routing.policy = raw.policy as RoutingPolicy;
  }
  if (raw.prefer !== undefined) {
    if (!Array.isArray(raw.prefer) || raw.prefer.length === 0 || raw.prefer.some((entry) => typeof entry !== "string" || entry.length === 0)) {
      return refuse("routing.prefer must be a non-empty list of provider ids.");
    }
    const prefer = raw.prefer as string[];
    if (new Set(prefer).size !== prefer.length) return refuse("routing.prefer lists a provider more than once.");
    routing.prefer = [...prefer];
  }
  if (raw.execution !== undefined) {
    if (!(PLACEMENTS as readonly unknown[]).includes(raw.execution)) {
      return refuse(`routing.execution must be one of: ${PLACEMENTS.join(", ")}; got ${JSON.stringify(raw.execution)}.`);
    }
    routing.execution = raw.execution as Placement;
  }
  if (raw.maxCostUsd !== undefined) {
    if (!isUsdString(raw.maxCostUsd)) {
      return refuse('routing.maxCostUsd must be a non-negative decimal string of USD with at most 6 decimals, such as "0.05".');
    }
    routing.maxCostUsd = raw.maxCostUsd;
  }
  if (routing.policy === "cheapest" && routing.prefer) {
    return refuse("routing.prefer applies to the preference policy, not cheapest.", 'Drop prefer, or set policy to "preference".');
  }
  if (routing.policy === "preference" && !routing.prefer) {
    return refuse("routing.policy preference needs routing.prefer, the providers in the order to try them.");
  }
  return { routing };
}

/** The refusal for a `prefer` entry the operation does not list, or undefined when every entry is listed. */
export function unlistedPreference(operation: string, routing: RoutingRequest, providers: readonly string[]): StructuredError | undefined {
  const unknown = routing.prefer?.find((id) => !providers.includes(id));
  if (unknown === undefined) return undefined;
  return usageError(
    `routing.prefer names "${unknown}", which is not listed for ${operation}. Available: ${providers.length > 0 ? providers.join(", ") : "none (it runs locally without a provider)"}.`,
    `Run 'vibe capability list --operation ${operation} --json' for its providers.`,
  );
}

/** What the caller's checks found for one candidate. */
export interface RoutingCandidateInput {
  provider: string | null;
  model: string | null;
  location: Location;
  /** The built-in deterministic provider: never chosen unless the request names it. */
  mock: boolean;
  estimate: CostEstimate | null;
  /** The first thing the candidate's own checks refused (resolution, key, backend, estimator, policy), or null. */
  problem: RoutingReason | null;
}

export interface RoutingInputs {
  operation: OperationId;
  requested: { provider: string | null; model: string | null };
  /** The request's parsed routing member; null when it has none. */
  routing: RoutingRequest | null;
  /** True when the policy allows only local work. */
  policyLocalOnly: boolean;
  /** In the capability descriptor's order. */
  candidates: RoutingCandidateInput[];
  /** Provider ids in the resolver's order (config default first): the default rule and its tie-break. */
  defaultOrder: readonly string[];
  /** The provider the resolver picked for a request with no provider and no routing member (null for a local operation). */
  defaultProvider?: string | null;
  /** Providers already tried by this job; each is ineligible with `failed_attempt`. */
  excluded?: readonly string[];
}

/** The policy a request is routed by. */
export function decisionPolicy(requested: { provider: string | null }, routing: RoutingRequest | null): DecisionPolicy {
  if (requested.provider !== null) return "explicit";
  if (!routing) return "default";
  return routing.policy ?? (routing.prefer ? "preference" : "default");
}

/** The effective placement: the stricter of the request's and the policy's; a request cannot loosen a local-only policy. */
export function effectivePlacement(requested: Placement | null, policyLocalOnly: boolean): EffectivePlacement {
  if (policyLocalOnly) return requested === "cloud_only" ? "none" : "local_only";
  return requested ?? "any";
}

/**
 * Why a candidate is out before its own checks matter, or null: another
 * provider was named or preferred, or it is the mock provider and was not
 * named. The caller skips checking such a candidate.
 */
export function preExcluded(
  candidate: { provider: string | null; mock: boolean },
  requested: { provider: string | null },
  routing: RoutingRequest | null,
): RoutingReason | null {
  const policy = decisionPolicy(requested, routing);
  if (policy === "explicit" && candidate.provider !== requested.provider) {
    return { code: "not_requested", message: `The request named ${requested.provider}.` };
  }
  const named = candidate.provider !== null && (candidate.provider === requested.provider || (routing?.prefer ?? []).includes(candidate.provider));
  if (candidate.mock && !named) {
    return { code: "named_only", message: `The built-in ${candidate.provider} provider runs only when a request names it.` };
  }
  if (policy === "preference" && (candidate.provider === null || !(routing?.prefer ?? []).includes(candidate.provider))) {
    return { code: "not_requested", message: "Not in the request's preference order." };
  }
  return null;
}

function placementReason(location: Location, requested: Placement | null, policyLocalOnly: boolean): RoutingReason | null {
  if (location === "remote" && policyLocalOnly) return { code: "placement", message: "The policy allows only local work; this candidate runs remotely." };
  if (location === "remote" && requested === "local_only") return { code: "placement", message: "The request asks for local execution only; this candidate runs remotely." };
  if (location === "local" && requested === "cloud_only") return { code: "placement", message: "The request asks for cloud execution only; this candidate runs on this machine." };
  return null;
}

function amountOf(estimate: CostEstimate | null): bigint | null {
  return estimate?.status === "estimated" && estimate.usd !== undefined && isUsdString(estimate.usd) ? parseUsd(estimate.usd) : null;
}

function costReason(estimate: CostEstimate | null, maxCostUsd: string | undefined): RoutingReason | null {
  if (maxCostUsd === undefined) return null;
  const amount = amountOf(estimate);
  if (amount === null) return { code: "unknown_cost", message: `Its cost is unknown, and the request allows at most $${maxCostUsd}.` };
  if (compare(amount, parseUsd(maxCostUsd)) > 0) {
    return { code: "over_max_cost", message: `Its estimate $${estimate?.usd} is above the request's maximum $${maxCostUsd}.` };
  }
  return null;
}

const ELIGIBLE: RoutingReason = { code: "eligible", message: "Can run the request." };

function reasonFor(candidate: RoutingCandidateInput, inputs: RoutingInputs): RoutingReason {
  const out = preExcluded(candidate, inputs.requested, inputs.routing);
  if (out) return out;
  if (candidate.provider !== null && (inputs.excluded ?? []).includes(candidate.provider)) {
    return { code: "failed_attempt", message: "An earlier attempt of this job failed on this provider." };
  }
  if (candidate.problem && RESOLUTION_CODES.has(candidate.problem.code)) return candidate.problem;
  const placement = placementReason(candidate.location, inputs.routing?.execution ?? null, inputs.policyLocalOnly);
  if (placement) return placement;
  if (candidate.problem) return candidate.problem;
  return costReason(candidate.estimate, inputs.routing?.maxCostUsd) ?? ELIGIBLE;
}

/** `pool` ordered by the selection rule: the first is the winner. */
function rank(pool: RoutingCandidate[], policy: DecisionPolicy, inputs: RoutingInputs): RoutingCandidate[] {
  const position = (list: readonly string[], candidate: RoutingCandidate) => {
    const at = candidate.provider === null ? -1 : list.indexOf(candidate.provider);
    return at === -1 ? list.length : at;
  };
  const indexed = pool.map((candidate, index) => ({ candidate, index }));
  const byIndex = (a: { index: number }, b: { index: number }) => a.index - b.index;
  switch (policy) {
    case "cheapest":
      return indexed
        .sort((a, b) => {
          const x = amountOf(a.candidate.estimate);
          const y = amountOf(b.candidate.estimate);
          if (x === null || y === null) return x === y ? byIndex(a, b) : x === null ? 1 : -1;
          return compare(x, y) || byIndex(a, b);
        })
        .map((entry) => entry.candidate);
    case "preference":
      return indexed.sort((a, b) => position(inputs.routing?.prefer ?? [], a.candidate) - position(inputs.routing?.prefer ?? [], b.candidate) || byIndex(a, b)).map((entry) => entry.candidate);
    case "default":
      return indexed.sort((a, b) => position(inputs.defaultOrder, a.candidate) - position(inputs.defaultOrder, b.candidate) || byIndex(a, b)).map((entry) => entry.candidate);
    case "explicit":
      return pool.filter((candidate) => candidate.provider === inputs.requested.provider);
  }
}

function ruleText(policy: DecisionPolicy, inputs: RoutingInputs, winner: RoutingCandidate | undefined): string {
  switch (policy) {
    case "explicit":
      return `explicit: the request named ${inputs.requested.provider}`;
    case "cheapest":
      return `cheapest: the lowest catalog estimate among eligible candidates${winner?.estimate?.usd !== undefined ? ` ($${winner.estimate.usd})` : ""}; unpriced candidates rank after priced ones and ties go to the capability order`;
    case "preference":
      return `preference: the first eligible provider in the stated order (${(inputs.routing?.prefer ?? []).join(", ")})`;
    case "default":
      if (inputs.candidates.every((candidate) => candidate.provider === null)) return `default: ${inputs.operation} runs on this machine without a provider`;
      if (!inputs.routing) return "default: no provider and no routing were given, so the resolver's provider runs (the configured default, else the first provider with a key)";
      return `default: the first eligible provider in the resolver's order (${inputs.defaultOrder.join(", ")})`;
  }
}

/**
 * Decide which candidate runs a request. Every candidate gets one reason,
 * the first that applies: another provider was named or preferred
 * (`not_requested`), the mock provider was not named (`named_only`), an
 * earlier attempt failed on it (`failed_attempt`), it cannot serve the
 * request as asked (`not_listed`, `unsupported_parameter`, `unknown_model`,
 * `retired_model`), the placement excludes it (`placement`), then what the
 * caller's checks found (`missing_key`, `backend_unavailable`,
 * `unsupported_request`, `policy`), then the maximum cost (`unknown_cost`,
 * `over_max_cost`); else `eligible`.
 *
 * The winner: with a provider named, that candidate when eligible; with no
 * routing member, the resolver's provider as before (whatever its
 * eligibility, so its refusal stays the one it always was); otherwise the
 * first eligible candidate by the policy, inside the preferred side first
 * under prefer_local / prefer_cloud. Null when none is eligible.
 */
export function decideRouting(inputs: RoutingInputs): RoutingDecision {
  const policy = decisionPolicy(inputs.requested, inputs.routing);
  const requestedPlacement = inputs.routing?.execution ?? null;
  const effective = effectivePlacement(requestedPlacement, inputs.policyLocalOnly);
  const candidates: RoutingCandidate[] = inputs.candidates.map((candidate) => {
    const reason = reasonFor(candidate, inputs);
    return {
      provider: candidate.provider,
      model: candidate.model,
      location: candidate.location,
      estimate: candidate.estimate,
      eligible: reason.code === "eligible",
      reason,
    };
  });

  let winner: RoutingCandidate | undefined;
  let placementFallback: boolean | undefined;
  if (!inputs.routing) {
    // No routing member: the provider the request named, or the resolver's, as before.
    const chosen = inputs.requested.provider ?? inputs.defaultProvider ?? null;
    winner = candidates.find((candidate) => candidate.provider === chosen);
  } else if (policy === "explicit") {
    winner = candidates.find((candidate) => candidate.provider === inputs.requested.provider && candidate.eligible);
  } else {
    const eligible = candidates.filter((candidate) => candidate.eligible);
    if (effective === "prefer_local" || effective === "prefer_cloud") {
      const side: Location = effective === "prefer_local" ? "local" : "remote";
      const preferred = eligible.filter((candidate) => candidate.location === side);
      winner = rank(preferred, policy, inputs)[0];
      if (!winner) {
        winner = rank(eligible, policy, inputs)[0];
        placementFallback = winner !== undefined;
      } else {
        placementFallback = false;
      }
    } else {
      winner = rank(eligible, policy, inputs)[0];
    }
  }

  let rule = ruleText(policy, inputs, winner);
  if (!winner) rule += policy === "explicit" ? "; it is not eligible" : "; no candidate is eligible";
  else if (!winner.eligible) rule += `; it is not eligible (${winner.reason.code}), so the request will not run`;
  if (placementFallback) {
    rule += `; no ${effective === "prefer_local" ? "local" : "cloud"} candidate was eligible, so a ${effective === "prefer_local" ? "cloud" : "local"} one runs`;
  }

  return {
    version: ROUTING_DECISION_VERSION,
    operation: inputs.operation,
    requested: { provider: inputs.requested.provider, model: inputs.requested.model },
    policy,
    ...(inputs.routing?.prefer ? { prefer: [...inputs.routing.prefer] } : {}),
    placement: { requested: requestedPlacement, policyLocalOnly: inputs.policyLocalOnly, effective },
    ...(inputs.routing?.maxCostUsd !== undefined ? { maxCostUsd: inputs.routing.maxCostUsd } : {}),
    candidates,
    winner: winner ? { provider: winner.provider, model: winner.model, location: winner.location } : null,
    rule,
    ...(placementFallback !== undefined ? { placementFallback } : {}),
  };
}
