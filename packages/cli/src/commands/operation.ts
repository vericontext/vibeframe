/**
 * `vibe operation`: run one operation through the execution contract.
 *
 * The request is checked against the operation's capability descriptor
 * before anything runs; an unknown operation, parameter, provider, or model
 * is a structured error and nothing is written. A run prints its receipt:
 * what ran, the input and output artifacts by sha256, the cost with its
 * basis, and technical validation. A failed run exits non-zero with the
 * receipt in the error's data.receipt.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess, usageError } from "./output.js";
import { executeOperation, receiptFailure, type Receipt } from "../execution/index.js";

/** `--params` as given on the command line (a JSON string) or merged from `--stdin` (an object). */
function parseParams(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      exitWithError(
        usageError(
          `--params is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          `Pass a JSON object, e.g. --params '{"input":"in.png","width":320,"height":180,"output":"out.png"}'.`,
        ),
      );
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    exitWithError(usageError("--params must be a JSON object.", "Run `vibe capability list --json` for each operation's parameters."));
  }
  return value as Record<string, unknown>;
}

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

export const operationCommand = new Command("operation")
  .description("Run one operation through the execution contract and print its receipt")
  .addHelpText("after", `
Operations and their parameters: vibe capability list --json.
Relative paths in --params resolve against the current directory.
The mock image provider draws a deterministic PNG and needs no key.

Examples:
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

applyTiers(operationCommand, { execute: "high" });
