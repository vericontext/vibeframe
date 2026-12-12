/**
 * `vibe policy`: the execution policy of a runtime state directory.
 *
 * The policy (`<stateDir>/policy.json`) says which operations, providers
 * and models may run, whether only local work may run, how unpriced work
 * is handled, when a request waits for approval, the most attempts and the
 * longest run per job, and the shared spend limit. `show` reads it; `set`
 * replaces it. Only this command writes the policy: no MCP tool can set or
 * loosen it. The runtime reads the file at each decision, so a change
 * applies without a restart.
 */

import { readFileSync } from "node:fs";
import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess, usageError, type ExecutorFailure } from "./output.js";
import { executePolicySet, executePolicyShow } from "../runtime/executors.js";
import type { ExecutionPolicy } from "../policy/policy.js";

const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";

function unwrap<T extends { success: true }>(label: string, fn: () => T | ExecutorFailure): T {
  let result: T | ExecutorFailure;
  try {
    result = fn();
  } catch (error) {
    exitWithError(failureFromError(error, `${label} failed`, { fallback: "general" }));
  }
  if (!result.success) exitWithError(result.failure);
  return result;
}

/** The policy's rules, one per line, in the order the runtime applies them. */
export function printPolicy(policy: ExecutionPolicy): void {
  const rows: Array<[string, string | undefined]> = [
    ["allowed operations", policy.allowedOperations?.join(", ")],
    ["allowed providers", policy.allowedProviders?.join(", ")],
    ["allowed models", policy.allowedModels?.join(", ")],
    ["local only", policy.localOnly === undefined ? undefined : String(policy.localOnly)],
    ["max attempts", policy.maxAttempts === undefined ? undefined : String(policy.maxAttempts)],
    ["max duration", policy.maxDurationSeconds === undefined ? undefined : `${policy.maxDurationSeconds} s`],
    ["unknown cost", policy.unknownCost],
    ["approval threshold", policy.approvalThresholdUsd === undefined ? undefined : `$${policy.approvalThresholdUsd}`],
    ["max spend", policy.maxSpendUsd === undefined ? undefined : `$${policy.maxSpendUsd}`],
  ];
  const set = rows.filter((row): row is [string, string] => row[1] !== undefined);
  if (set.length === 0) console.log(chalk.dim("  (no rules: nothing is restricted)"));
  for (const [name, value] of set) console.log(`  ${name.padEnd(19)} ${value}`);
}

/** A comma-separated list flag as an array; an empty list is passed on so the schema refuses it. */
function list(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** A whole-number flag as a number; anything else is passed on as given, so the schema refuses it. */
function integer(raw: string): number | string {
  return /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
}

interface PolicySetOptions {
  file?: string;
  allowProviders?: string;
  allowModels?: string;
  allowOperations?: string;
  maxSpend?: string;
  maxAttempts?: string;
  maxDuration?: string;
  localOnly?: boolean;
  unknownCost?: string;
  approvalThreshold?: string;
  stateDir?: string;
}

/** The rules given as flags, as policy fields. */
function ruleFlags(options: PolicySetOptions): Record<string, unknown> {
  const rules: Record<string, unknown> = {};
  if (options.allowOperations !== undefined) rules.allowedOperations = list(options.allowOperations);
  if (options.allowProviders !== undefined) rules.allowedProviders = list(options.allowProviders);
  if (options.allowModels !== undefined) rules.allowedModels = list(options.allowModels);
  if (options.localOnly !== undefined) rules.localOnly = options.localOnly;
  if (options.maxAttempts !== undefined) rules.maxAttempts = integer(options.maxAttempts);
  if (options.maxDuration !== undefined) rules.maxDurationSeconds = integer(options.maxDuration);
  if (options.unknownCost !== undefined) rules.unknownCost = options.unknownCost;
  if (options.approvalThreshold !== undefined) rules.approvalThresholdUsd = options.approvalThreshold;
  if (options.maxSpend !== undefined) rules.maxSpendUsd = options.maxSpend;
  return rules;
}

/**
 * The document to write: the `--file` document with the rule flags laid
 * over it. Text that is not JSON, or JSON that is not an object, is passed
 * on as it is, so the executor refuses it with `POLICY_INVALID`.
 */
function policyDocument(options: PolicySetOptions): unknown {
  const flags = ruleFlags(options);
  let text: string | undefined;
  if (options.file !== undefined) {
    try {
      text = readFileSync(options.file, "utf-8");
    } catch (error) {
      exitWithError(usageError(`Cannot read --file ${options.file}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  if (Object.keys(flags).length === 0) {
    if (text === undefined) {
      exitWithError(
        usageError(
          "Nothing to set: pass rule flags, --file <json>, or both.",
          "Example: vibe policy set --max-spend 10.00 --approval-threshold 1.00. To remove every rule, set a file holding {}.",
        ),
      );
    }
    return text;
  }
  if (text === undefined) return flags;
  let base: unknown;
  try {
    base = JSON.parse(text);
  } catch {
    return text;
  }
  if (!base || typeof base !== "object" || Array.isArray(base)) return base;
  return { ...(base as Record<string, unknown>), ...flags };
}

export const policyCommand = new Command("policy")
  .description("Show or set the execution policy of a runtime state directory: allowed work, approval threshold, limits, and the shared spend limit")
  .addHelpText("after", `
The policy is one JSON document per runtime state directory
(<stateDir>/policy.json). With no policy nothing is restricted. vibe
operation execute, vibe job submit, and their MCP tools enforce it before
any provider request; vibe operation validate and estimate report what it
would decide. Other paid commands (vibe generate, edit, build, run, remix,
take extend|edit) keep their own --max-cost ceiling and are not gated by it.

policy set replaces the whole policy with the --file document, with the
rule flags laid over it; rules not given are removed. Amounts are decimal
strings of USD with at most 6 decimals. Only the CLI writes the policy; no
MCP tool can set or loosen it.

Examples:
  $ vibe policy set --max-spend 10.00 --approval-threshold 1.00 --json
  $ vibe policy set --allow-providers mock,openai --max-attempts 2 --max-duration 900
  $ vibe policy set --local-only
  $ vibe policy set --file policy.json --max-spend 25.00
  $ vibe policy show --json
  $ vibe budget show --json
`);

policyCommand
  .command("show")
  .description("Show the execution policy of the runtime state directory")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action((options: { stateDir?: string }) => {
    const startedAt = Date.now();
    const result = unwrap("policy show", () => executePolicyShow(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}));
    const { stateDir, path, configured, policy, effective } = result;
    if (isJsonMode()) {
      outputSuccess({ command: "policy show", startedAt, costUsd: 0, data: { stateDir, path, configured, policy, effective } });
      return;
    }
    if (!policy) {
      console.log(`No execution policy in ${stateDir}: nothing is restricted.`);
      console.log(chalk.dim("  Set one with: vibe policy set --max-spend 10.00"));
      return;
    }
    console.log(`${chalk.bold("Execution policy")}  ${path}`);
    printPolicy(policy);
    if (effective && policy.unknownCost === undefined) console.log(chalk.dim(`  unknown cost is ${effective.unknownCost} by default`));
  });

policyCommand
  .command("set")
  .description("Replace the execution policy of the runtime state directory (from rule flags and/or a JSON file)")
  .option("--file <json>", "A JSON file holding the policy document; rule flags are laid over it")
  .option("--allow-operations <list>", "Comma-separated operations that may run, e.g. media.resize,image.generate")
  .option("--allow-providers <list>", "Comma-separated providers that may run, e.g. mock,openai")
  .option("--allow-models <list>", "Comma-separated catalog model ids that may run")
  .option("--local-only", "Only local operations and the mock provider may run")
  .option("--max-attempts <n>", "The most attempts one job may make, the first included")
  .option("--max-duration <seconds>", "The longest one job may run, in seconds")
  .option("--unknown-cost <mode>", "Unpriced work: allow, approve, or deny (default deny under --max-spend, else allow)")
  .option("--approval-threshold <usd>", "Requests estimated above this amount wait for approval, e.g. 1.00")
  .option("--max-spend <usd>", "The shared spend limit of the state directory, e.g. 10.00")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action((options: PolicySetOptions) => {
    const startedAt = Date.now();
    const policy = policyDocument(options);
    const result = unwrap("policy set", () =>
      executePolicySet({ policy, ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}) }),
    );
    if (isJsonMode()) {
      outputSuccess({ command: "policy set", startedAt, costUsd: 0, data: { stateDir: result.stateDir, path: result.path, policy: result.policy } });
      return;
    }
    console.log(`${chalk.green("Policy set")}  ${result.path}`);
    printPolicy(result.policy);
  });

applyTiers(policyCommand, { show: "free", set: "free" });
