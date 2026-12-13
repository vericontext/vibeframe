/**
 * `vibe operation`: run one operation through the execution contract, or
 * check or price it without running it.
 *
 * The request is checked against the operation's capability descriptor
 * and the execution policy before anything runs; an unknown operation,
 * parameter, provider, or model, or a policy refusal, is a structured error
 * and nothing is written. A run prints its receipt: what ran, the input and
 * output artifacts by sha256, the cost with its basis, and technical
 * validation. A failed run, or a partial one (its output misses its
 * outcome contract), exits non-zero with the receipt in the error's
 * data.receipt.
 *
 * `validate` and `estimate` call the contract's own entry points: they make
 * no provider request, write no file, create no job and reserve nothing.
 *
 * The routing flags (`--routing`, `--routing-policy`, `--prefer`,
 * `--execution`, `--max-cost-usd`) build the request's `routing` member,
 * which chooses the provider when --params names none. Every result
 * carries the routing decision (`routing` in the JSON output); the human
 * output prints its winner, its rule and why each other candidate is not
 * eligible.
 *
 * `--outcome <json>` gives the request's `outcome` contract: what the
 * output must be (format, resolution, aspect ratio, a duration range, audio,
 * how many artifacts). The run is measured against it and the receipt
 * gains its outcome section (`outcome` in the JSON output); the human
 * output prints the four verdicts, the stop reason and each attempt. An
 * execute makes one attempt; attempts beyond it run only as a durable job
 * (`vibe job submit --outcome`).
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { parseParams } from "./_shared/parse-params.js";
import { addOutcomeOptions, outcomeFromFlags, outcomeLines, type OutcomeFlags } from "./_shared/outcome-options.js";
import { addRoutingOptions, exitWithRefusal, routingFromFlags, routingLines, type RoutingFlags } from "./_shared/routing-options.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess } from "./output.js";
import {
  estimateOperation,
  executeOperation,
  receiptFailure,
  validateOperation,
  type OperationEstimate,
  type Receipt,
  type ExecutionRequest,
  type ValidatedOperation,
} from "../execution/index.js";
import type { CostEstimate, PolicyDecision } from "../policy/accounting.js";

/** One line for an operation result such as media.inspect's probe: streams and container. */
function summarizeResult(result: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(result.streams)) {
    for (const stream of result.streams as Array<Record<string, unknown>>) {
      const size = stream.width !== undefined && stream.height !== undefined ? ` ${String(stream.width)}x${String(stream.height)}` : "";
      parts.push(`${String(stream.codec_type ?? "stream")} ${String(stream.codec_name ?? "?")}${size}`);
    }
  }
  const format = result.format as Record<string, unknown> | undefined;
  if (format?.format_name !== undefined) parts.push(`format ${String(format.format_name)}${format.duration !== undefined ? ` ${String(format.duration)}s` : ""}`);
  return parts.length > 0 ? parts.join(", ") : JSON.stringify(result);
}

function printRouting(lines: string[]): void {
  for (const line of lines) console.log(chalk.dim(line));
}

/** The receipt; a routed request's decision too. */
function printReceipt(receipt: Receipt, routed: boolean): void {
  const by = receipt.provider ? ` via ${receipt.provider}${receipt.model ? `/${receipt.model}` : ""}` : "";
  console.log(`${chalk.bold(receipt.operation)}${by}  ${chalk.green(receipt.status)}  ${receipt.executionId}`);
  for (const output of receipt.outputs) {
    const size = output.width !== undefined && output.height !== undefined ? ` ${output.width}x${output.height}` : "";
    console.log(`  output ${output.path}  ${output.mimeType}${size}  ${output.bytes} bytes`);
  }
  if (receipt.result) console.log(`  result ${summarizeResult(receipt.result)}`);
  console.log(`  cost $${receipt.cost.usd} (${receipt.cost.basis})${receipt.takeId ? `  take ${receipt.takeId}` : ""}`);
  if (routed && receipt.routing) printRouting(routingLines(receipt.routing));
  if (receipt.outcome) for (const line of outcomeLines(receipt.outcome)) console.log(line);
  console.log(chalk.dim(`  validation ${receipt.validation.technical.status}, ${receipt.timing.durationMs} ms. Use --json for the full receipt.`));
}

function describeEstimate(estimate: CostEstimate): string {
  return estimate.status === "estimated" ? `$${estimate.usd ?? "?"} (${estimate.basis})` : `unknown (${estimate.basis})`;
}

function describeDecision(decision: PolicyDecision): string {
  return `${decision.outcome}${decision.rules.length > 0 ? ` (rules: ${decision.rules.join(", ")})` : " (no policy)"}`;
}

function describeTarget(result: Pick<ValidatedOperation, "operation" | "provider" | "model" | "location" | "executionMode">): string {
  const by = result.provider ? ` via ${result.provider}${result.model ? `/${result.model}` : ""}` : "";
  return `${chalk.bold(result.operation)}${by}  ${result.location}, ${result.executionMode}`;
}

function printValidated(validated: ValidatedOperation): void {
  console.log(`${describeTarget(validated)}  ${chalk.green("valid")}`);
  console.log(`  estimate ${describeEstimate(validated.estimate)}`);
  console.log(`  policy ${describeDecision(validated.decision)}`);
  printRouting(routingLines(validated.routing));
  if (validated.executionMode === "async") console.log(chalk.dim(`  Runs only as a durable job: vibe job submit ${validated.operation} --params '<json>'.`));
}

function printEstimate(estimate: OperationEstimate): void {
  console.log(describeTarget(estimate));
  console.log(`  estimate ${describeEstimate(estimate.estimate)}`);
  if (estimate.decision) console.log(`  policy ${describeDecision(estimate.decision)}`);
  if (estimate.refusal) console.log(chalk.red(`  policy would refuse: ${estimate.refusal.code}: ${estimate.refusal.error}`));
  printRouting(routingLines(estimate.routing));
}

interface RequestOptions extends RoutingFlags, OutcomeFlags {
  params?: unknown;
}

/** The execution request of a command: the operation, its --params, the routing flags and --outcome. */
function requestOf(operation: string, options: RequestOptions): ExecutionRequest {
  const params = parseParams(options.params);
  const routing = routingFromFlags(options);
  const outcome = outcomeFromFlags(options);
  return { operation, params, ...(routing !== undefined ? { routing } : {}), ...(outcome !== undefined ? { outcome } : {}) };
}

/**
 * Exit with a run that did not complete: a failed one, or a partial one
 * whose output misses its outcome contract. Without --json the outcome
 * section is printed first, so the verdicts and the stop reason are
 * visible; the error envelope carries the whole receipt in data.receipt.
 */
function exitWithReceipt(receipt: Receipt): never {
  if (!isJsonMode() && receipt.outcome) {
    console.error(`${chalk.bold(receipt.operation)}  ${chalk.red(receipt.status)}  ${receipt.executionId}`);
    for (const line of outcomeLines(receipt.outcome)) console.error(line);
  }
  exitWithError(receiptFailure(receipt));
}

export const operationCommand = new Command("operation")
  .description("Run one operation through the execution contract, or validate or estimate it without running it")
  .addHelpText("after", `
Operations and their parameters: vibe capability list --json.
Relative paths in --params resolve against the current directory.
The mock image provider draws a deterministic PNG and needs no key.
validate and estimate run nothing, write nothing and reserve nothing; they
read the execution policy of the runtime state directory
($VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime), as execute does.

Routing: with no provider in --params, --routing-policy cheapest picks the
lowest catalog estimate among eligible providers, --prefer a,b the first
eligible one in that order, --execution limits where it may run, and
--max-cost-usd caps one run's estimate. A provider named in --params is
honoured or refused, never replaced. The decision (every candidate with
its reason, the winner and the rule) is in the output's routing member; a
request no candidate can serve is refused with NO_ELIGIBLE_PROVIDER.

Outcome: --outcome '<json>' states what the output must be; execute
measures it, prints the four verdicts (execution, integrity, technical,
compliance) and exits non-zero when the run is partial (whole output that
misses a requirement) or failed. Further attempts run only as a job.

Examples:
  $ vibe operation validate image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe operation estimate image.generate --params '{"provider":"openai","prompt":"test","output":"gen.png"}' --json
  $ vibe operation estimate image.generate --params '{"prompt":"test","output":"gen.png"}' --routing-policy cheapest --json
  $ vibe operation validate image.generate --params '{"prompt":"test","output":"gen.png"}' --prefer gemini,openai --execution cloud_only --max-cost-usd 0.05 --json
  $ vibe operation execute image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe operation execute media.resize --params '{"input":"gen.png","width":320,"height":180,"output":"small.png"}' --json
  $ vibe operation execute media.thumbnail --params '{"input":"gen.png","width":160,"height":90,"output":"thumb.jpg"}' --json
  $ vibe operation execute media.inspect --params '{"input":"gen.png"}' --json
  $ vibe operation execute video.generate --params '{"provider":"mock","prompt":"test","image":"gen.png","duration":2,"output":"clip.mp4"}' --outcome '{"requirements":{"format":"video/mp4","durationSeconds":{"min":1,"max":3}}}' --json
`);

addOutcomeOptions(
  addRoutingOptions(
    operationCommand
      .command("execute")
      .description("Execute an operation with JSON parameters and print its receipt")
      .argument("<operation>", "Operation id, e.g. image.generate or media.resize")
      .option("--params <json>", "Operation parameters as a JSON object"),
  ),
).action(async (operation: string, options: RequestOptions) => {
  const startedAt = Date.now();
  const request = requestOf(operation, options);
  let result: Awaited<ReturnType<typeof executeOperation>>;
  try {
    result = await executeOperation(request, { cwd: process.cwd(), via: "cli" });
  } catch (error) {
    exitWithError(failureFromError(error, `${operation} failed`, { fallback: "general" }));
  }
  if (!result.ok) exitWithRefusal(result.failure);
  const { receipt } = result;
  if (receipt.status !== "completed") exitWithReceipt(receipt);
  if (isJsonMode()) {
    outputSuccess({
      command: "operation execute",
      startedAt,
      costUsd: receipt.cost.usd,
      costEstimated: !receipt.cost.verified,
      data: { receipt },
    });
    return;
  }
  printReceipt(receipt, request.routing !== undefined);
});

addOutcomeOptions(
  addRoutingOptions(
    operationCommand
      .command("validate")
      .description("Check a request against the contract and the execution policy without running it; a refusal is the one execute would give")
      .argument("<operation>", "Operation id, e.g. image.generate or media.resize")
      .option("--params <json>", "Operation parameters as a JSON object"),
  ),
).action(async (operation: string, options: RequestOptions) => {
  const startedAt = Date.now();
  const request = requestOf(operation, options);
  let result: Awaited<ReturnType<typeof validateOperation>>;
  try {
    result = await validateOperation(request, { cwd: process.cwd(), via: "cli" });
  } catch (error) {
    exitWithError(failureFromError(error, `Validating ${operation} failed`, { fallback: "general" }));
  }
  if (!result.ok) exitWithRefusal(result.failure);
  if (isJsonMode()) {
    outputSuccess({ command: "operation validate", startedAt, costUsd: 0, data: { valid: true, ...result.validated } });
    return;
  }
  printValidated(result.validated);
});

addOutcomeOptions(
  addRoutingOptions(
    operationCommand
      .command("estimate")
      .description("Estimate what a request would cost from the model catalog, and what the execution policy would decide, without running it")
      .argument("<operation>", "Operation id, e.g. image.generate or video.generate")
      .option("--params <json>", "Operation parameters as a JSON object"),
  ),
).action(async (operation: string, options: RequestOptions) => {
  const startedAt = Date.now();
  const request = requestOf(operation, options);
  let result: Awaited<ReturnType<typeof estimateOperation>>;
  try {
    result = await estimateOperation(request, { cwd: process.cwd(), via: "cli" });
  } catch (error) {
    exitWithError(failureFromError(error, `Estimating ${operation} failed`, { fallback: "general" }));
  }
  if (!result.ok) exitWithRefusal(result.failure);
  if (isJsonMode()) {
    outputSuccess({ command: "operation estimate", startedAt, costUsd: 0, data: { ...result.estimate } });
    return;
  }
  printEstimate(result.estimate);
});

applyTiers(operationCommand, { execute: "high", validate: "free", estimate: "free" });
