/**
 * `vibe operation`: run one operation through the execution contract, or
 * check or price it without running it.
 *
 * The request is checked against the operation's capability descriptor
 * and the execution policy before anything runs; an unknown operation,
 * parameter, provider, or model, or a policy refusal, is a structured error
 * and nothing is written. A run prints its receipt: what ran, the input and
 * output artifacts by sha256, the cost with its basis, and technical
 * validation. A failed run exits non-zero with the receipt in the error's
 * data.receipt.
 *
 * `validate` and `estimate` call the contract's own entry points: they make
 * no provider request, write no file, create no job and reserve nothing.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { parseParams } from "./_shared/parse-params.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess } from "./output.js";
import {
  estimateOperation,
  executeOperation,
  receiptFailure,
  validateOperation,
  type OperationEstimate,
  type Receipt,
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

function printReceipt(receipt: Receipt): void {
  const by = receipt.provider ? ` via ${receipt.provider}${receipt.model ? `/${receipt.model}` : ""}` : "";
  console.log(`${chalk.bold(receipt.operation)}${by}  ${chalk.green(receipt.status)}  ${receipt.executionId}`);
  for (const output of receipt.outputs) {
    const size = output.width !== undefined && output.height !== undefined ? ` ${output.width}x${output.height}` : "";
    console.log(`  output ${output.path}  ${output.mimeType}${size}  ${output.bytes} bytes`);
  }
  if (receipt.result) console.log(`  result ${summarizeResult(receipt.result)}`);
  console.log(`  cost $${receipt.cost.usd} (${receipt.cost.basis})${receipt.takeId ? `  take ${receipt.takeId}` : ""}`);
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
  if (validated.executionMode === "async") console.log(chalk.dim(`  Runs only as a durable job: vibe job submit ${validated.operation} --params '<json>'.`));
}

function printEstimate(estimate: OperationEstimate): void {
  console.log(describeTarget(estimate));
  console.log(`  estimate ${describeEstimate(estimate.estimate)}`);
  if (estimate.decision) console.log(`  policy ${describeDecision(estimate.decision)}`);
  if (estimate.refusal) console.log(chalk.red(`  policy would refuse: ${estimate.refusal.code}: ${estimate.refusal.error}`));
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

Examples:
  $ vibe operation validate image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe operation estimate image.generate --params '{"provider":"openai","prompt":"test","output":"gen.png"}' --json
  $ vibe operation execute image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe operation execute media.resize --params '{"input":"gen.png","width":320,"height":180,"output":"small.png"}' --json
  $ vibe operation execute media.thumbnail --params '{"input":"gen.png","width":160,"height":90,"output":"thumb.jpg"}' --json
  $ vibe operation execute media.inspect --params '{"input":"gen.png"}' --json
`);

operationCommand
  .command("execute")
  .description("Execute an operation with JSON parameters and print its receipt")
  .argument("<operation>", "Operation id, e.g. image.generate or media.resize")
  .option("--params <json>", "Operation parameters as a JSON object")
  .action(async (operation: string, options: { params?: unknown }) => {
    const startedAt = Date.now();
    const params = parseParams(options.params);
    let result: Awaited<ReturnType<typeof executeOperation>>;
    try {
      result = await executeOperation({ operation, params }, { cwd: process.cwd(), via: "cli" });
    } catch (error) {
      exitWithError(failureFromError(error, `${operation} failed`, { fallback: "general" }));
    }
    if (!result.ok) exitWithError(result.failure);
    const { receipt } = result;
    if (receipt.status === "failed") exitWithError(receiptFailure(receipt));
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
    printReceipt(receipt);
  });

operationCommand
  .command("validate")
  .description("Check a request against the contract and the execution policy without running it; a refusal is the one execute would give")
  .argument("<operation>", "Operation id, e.g. image.generate or media.resize")
  .option("--params <json>", "Operation parameters as a JSON object")
  .action(async (operation: string, options: { params?: unknown }) => {
    const startedAt = Date.now();
    const params = parseParams(options.params);
    let result: Awaited<ReturnType<typeof validateOperation>>;
    try {
      result = await validateOperation({ operation, params }, { cwd: process.cwd(), via: "cli" });
    } catch (error) {
      exitWithError(failureFromError(error, `Validating ${operation} failed`, { fallback: "general" }));
    }
    if (!result.ok) exitWithError(result.failure);
    if (isJsonMode()) {
      outputSuccess({ command: "operation validate", startedAt, costUsd: 0, data: { valid: true, ...result.validated } });
      return;
    }
    printValidated(result.validated);
  });

operationCommand
  .command("estimate")
  .description("Estimate what a request would cost from the model catalog, and what the execution policy would decide, without running it")
  .argument("<operation>", "Operation id, e.g. image.generate or video.generate")
  .option("--params <json>", "Operation parameters as a JSON object")
  .action(async (operation: string, options: { params?: unknown }) => {
    const startedAt = Date.now();
    const params = parseParams(options.params);
    let result: Awaited<ReturnType<typeof estimateOperation>>;
    try {
      result = await estimateOperation({ operation, params }, { cwd: process.cwd(), via: "cli" });
    } catch (error) {
      exitWithError(failureFromError(error, `Estimating ${operation} failed`, { fallback: "general" }));
    }
    if (!result.ok) exitWithError(result.failure);
    if (isJsonMode()) {
      outputSuccess({ command: "operation estimate", startedAt, costUsd: 0, data: { ...result.estimate } });
      return;
    }
    printEstimate(result.estimate);
  });

applyTiers(operationCommand, { execute: "high", validate: "free", estimate: "free" });
