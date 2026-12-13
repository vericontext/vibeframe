/**
 * The routing flags of the execution contract commands (`vibe operation
 * validate|estimate|execute`, `vibe job submit`): `--routing <json>` for
 * the whole `routing` member, and `--routing-policy`, `--prefer`,
 * `--execution` and `--max-cost-usd` for its fields, which override the
 * same field of `--routing`. The result is checked by the contract's own
 * `parseRouting`, so a bad value is the same usage error the MCP tools and
 * the HTTP API give. The decision a command gets back is printed by
 * `routingLines`: the winner, the rule, and one line per candidate that
 * is not eligible.
 */

import type { Command } from "commander";
import chalk from "chalk";

import { exitWithError, isJsonMode, usageError, type StructuredError } from "../output.js";
import { PLACEMENTS, ROUTING_POLICIES, parseRouting, type RoutingDecision, type RoutingRequest } from "../../execution/routing.js";

/**
 * The routing flags as commander parses them: strings from the command
 * line, or any JSON value merged from `--stdin` (`routing` as an object,
 * `prefer` as a list), which `parseRouting` then checks like any other.
 */
export interface RoutingFlags {
  routing?: unknown;
  routingPolicy?: unknown;
  prefer?: unknown;
  execution?: unknown;
  maxCostUsd?: unknown;
}

/** Add the routing flags to a command. */
export function addRoutingOptions(command: Command): Command {
  return command
    .option("--routing <json>", "The request's routing member as a JSON object (policy, prefer, execution, maxCostUsd); --routing-policy, --prefer, --execution and --max-cost-usd override its fields")
    .option("--routing-policy <policy>", `How to choose the provider when --params names none: ${ROUTING_POLICIES.join(" or ")}`)
    .option("--prefer <providers>", "Providers in the order to try them, comma-separated (implies --routing-policy preference)")
    .option("--execution <placement>", `Where the request may run: ${PLACEMENTS.join(", ")}`)
    .option("--max-cost-usd <amount>", 'The most one run may cost, as decimal USD such as "0.05"; a provider priced above it, or not priced, is not eligible');
}

/**
 * The request's `routing` member from the flags: undefined when none is
 * given, else the parsed member or the usage error `parseRouting` gives.
 */
export function buildRouting(flags: RoutingFlags): { routing?: RoutingRequest } | { failure: StructuredError } {
  let base: unknown = flags.routing ?? {};
  if (typeof flags.routing === "string") {
    try {
      base = JSON.parse(flags.routing);
    } catch (error) {
      return {
        failure: usageError(
          `--routing is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          `Pass a JSON object, e.g. --routing '{"policy":"cheapest","execution":"cloud_only","maxCostUsd":"0.05"}'.`,
        ),
      };
    }
  }
  const given = flags.routing !== undefined || [flags.routingPolicy, flags.prefer, flags.execution, flags.maxCostUsd].some((value) => value !== undefined);
  if (!given) return {};
  // A non-object --routing is refused by parseRouting, with or without flags beside it.
  const merged: unknown =
    base && typeof base === "object" && !Array.isArray(base)
      ? {
          ...(base as Record<string, unknown>),
          ...(flags.routingPolicy !== undefined ? { policy: flags.routingPolicy } : {}),
          ...(flags.prefer !== undefined ? { prefer: typeof flags.prefer === "string" ? flags.prefer.split(",").map((entry) => entry.trim()) : flags.prefer } : {}),
          ...(flags.execution !== undefined ? { execution: flags.execution } : {}),
          ...(flags.maxCostUsd !== undefined ? { maxCostUsd: flags.maxCostUsd } : {}),
        }
      : base;
  const parsed = parseRouting(merged);
  return "failure" in parsed ? parsed : { routing: parsed.routing };
}

/** `buildRouting`, exiting with its usage error. */
export function routingFromFlags(flags: RoutingFlags): RoutingRequest | undefined {
  const built = buildRouting(flags);
  if ("failure" in built) exitWithError(built.failure);
  return built.routing;
}

function describeWinner(decision: RoutingDecision): string {
  const winner = decision.winner;
  if (!winner) return "none";
  const name = winner.provider === null ? "this machine (no provider)" : `${winner.provider}${winner.model ? `/${winner.model}` : ""}`;
  return `${name}, ${winner.location}`;
}

/** A routing decision for a person: the winner, the rule, and one line per candidate that is not eligible. */
export function routingLines(decision: RoutingDecision): string[] {
  const lines = [`  routing ${decision.policy}, placement ${decision.placement.effective}: ${describeWinner(decision)}`, `    rule ${decision.rule}`];
  for (const candidate of decision.candidates) {
    if (candidate.eligible) continue;
    lines.push(`    ${candidate.provider ?? "local"}: ${candidate.reason.code}: ${candidate.reason.message}`);
  }
  for (const step of decision.fallback ?? []) {
    const to = step.to ?? "no candidate";
    lines.push(`    fallback after attempt ${step.attempt}: ${step.from} (${step.kind}) -> ${to}, ${step.outcome}${step.reason ? ` (${step.reason})` : ""}`);
  }
  return lines;
}

/**
 * Exit with a refusal. A refusal that carries a routing decision in
 * data.routing (`NO_ELIGIBLE_PROVIDER`, `PROVIDER_NOT_ELIGIBLE`, and the
 * other refusals of a request routing checked) first prints it for a
 * person, so each candidate's reason is visible without --json, whose
 * error envelope carries the decision as it is.
 */
export function exitWithRefusal(failure: StructuredError): never {
  const decision = failure.data?.routing as RoutingDecision | undefined;
  if (!isJsonMode() && decision && Array.isArray(decision.candidates)) {
    for (const line of routingLines(decision)) console.error(chalk.dim(line));
  }
  exitWithError(failure);
}
