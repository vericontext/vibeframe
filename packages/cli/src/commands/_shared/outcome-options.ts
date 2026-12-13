/**
 * The outcome flag of the execution contract commands (`vibe operation
 * validate|estimate|execute`, `vibe job submit`): `--outcome <json>` for
 * the request's whole `outcome` member. The flag only reads the JSON; the
 * contract checks the member (`parseOutcome`), so a malformed contract is
 * the same usage error the MCP tools and the HTTP API give.
 *
 * `outcomeLines` prints a receipt's outcome section for a person: the four
 * verdicts with their failed checks, the semantic record, the stop reason
 * and one line per attempt.
 */

import type { Command } from "commander";

import { exitWithError, usageError, type StructuredError } from "../output.js";
import { VERDICT_ORDER, type AttemptEvidence, type OutcomeContract, type OutcomeVerdicts, type ReceiptOutcome } from "../../execution/outcome.js";
import type { JobOutcomeState } from "../../jobs/store.js";

/** The outcome flag as commander parses it: a string from the command line, or any JSON value merged from `--stdin`. */
export interface OutcomeFlags {
  outcome?: unknown;
}

/** Add the outcome flag to a command. */
export function addOutcomeOptions(command: Command): Command {
  return command.option(
    "--outcome <json>",
    "The request's outcome contract as a JSON object: requirements (format, resolution, aspectRatio, durationSeconds, audio, artifactCount), attempts ({\"max\": n}), maxSpendUsd and semantic ({\"evaluator\": name}); the output is measured against it and the receipt records the verdicts",
  );
}

/**
 * The request's `outcome` member from the flag: undefined when none is
 * given, else the JSON value as given (the contract checks it), or a usage
 * error when the string is not JSON.
 */
export function buildOutcome(flags: OutcomeFlags): { outcome?: OutcomeContract } | { failure: StructuredError } {
  if (flags.outcome === undefined) return {};
  if (typeof flags.outcome !== "string") return { outcome: flags.outcome as OutcomeContract };
  try {
    return { outcome: JSON.parse(flags.outcome) as OutcomeContract };
  } catch (error) {
    return {
      failure: usageError(
        `--outcome is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        `Pass a JSON object, e.g. --outcome '{"requirements":{"durationSeconds":{"min":4,"max":6}},"attempts":{"max":2}}'.`,
      ),
    };
  }
}

/** `buildOutcome`, exiting with its usage error. */
export function outcomeFromFlags(flags: OutcomeFlags): OutcomeContract | undefined {
  const built = buildOutcome(flags);
  if ("failure" in built) exitWithError(built.failure);
  return built.outcome;
}

/** The four verdicts, one line each, with the checks that failed under a verdict that failed. */
function verdictLines(verdicts: OutcomeVerdicts, indent: string): string[] {
  const lines: string[] = [];
  for (const name of VERDICT_ORDER) {
    const verdict = verdicts[name];
    lines.push(`${indent}${name} ${verdict.status}${verdict.reason ? `: ${verdict.reason}` : ""}`);
    for (const check of verdict.checks) {
      if (check.status === "failed") lines.push(`${indent}  ${check.name}: expected ${check.expected}, actual ${check.actual}`);
    }
  }
  return lines;
}

/** One attempt on one line: what ran, how each verdict went, and what it cost. */
function attemptLine(attempt: AttemptEvidence): string {
  const by = attempt.provider ? `${attempt.provider}${attempt.model ? `/${attempt.model}` : ""}` : "local";
  const verdicts = VERDICT_ORDER.map((name) => `${name} ${attempt.verdicts[name].status}`).join(", ");
  const cost = attempt.cost.usd !== undefined ? `$${attempt.cost.usd}` : "cost unknown";
  const error = attempt.error ? `, ${attempt.error.code}${attempt.error.kind ? ` (${attempt.error.kind})` : ""}` : "";
  return `attempt ${attempt.attempt} ${by}: ${verdicts}, semantic ${attempt.semantic.status}, ${cost} (${attempt.cost.status})${error}`;
}

/** A receipt's outcome section for a person: the verdicts, the semantic record, the stop reason and each attempt. */
export function outcomeLines(outcome: ReceiptOutcome): string[] {
  const semantic = outcome.semantic;
  const evaluator = semantic.evaluator ? ` by ${semantic.evaluator.id} ${semantic.evaluator.version}` : "";
  const score = semantic.score !== undefined ? `, score ${semantic.score}` : "";
  return [
    `  outcome: stopped ${outcome.stopReason} after ${outcome.submissions} submission(s)`,
    ...(outcome.stopDetail?.message ? [`    ${outcome.stopDetail.message}`] : []),
    ...verdictLines(outcome.verdicts, "    "),
    `    semantic ${semantic.status}${evaluator}${semantic.probabilistic ? " (probabilistic)" : ""}${score}${semantic.reason ? `: ${semantic.reason}` : ""}`,
    ...outcome.attempts.map((attempt) => `    ${attemptLine(attempt)}`),
  ];
}

/** The attempts a job's loop recorded so far, and why it stopped or what it queued next. */
export function jobOutcomeLines(state: JobOutcomeState): string[] {
  const lines = state.attempts.map((attempt) => `    ${attemptLine(attempt)}`);
  const head = state.stopReason ? [`  outcome: stopped ${state.stopReason}`, ...(state.stopDetail?.message ? [`    ${state.stopDetail.message}`] : [])] : ["  outcome: in progress"];
  lines.unshift(...head);
  if (state.pending) {
    const estimate = state.pending.estimateUsd !== undefined ? `, estimated $${state.pending.estimateUsd}` : "";
    lines.push(`    next attempt ${state.pending.attempt}${estimate}${state.pending.waiting === "approval" ? ", waiting for approval" : ", queued"}`);
  }
  return lines;
}
