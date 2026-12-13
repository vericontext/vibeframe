/**
 * `vibe budget`: where the shared budget of a runtime state directory
 * stands. The limit is the execution policy's `maxSpendUsd` (set with
 * `vibe policy set --max-spend`); reserved, settled and remaining are folded
 * read-only from the job journal, so this answers with or without a
 * runtime. Every amount is a decimal string of USD.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess } from "./output.js";
import { executeBudgetShow } from "../runtime/executors.js";

const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";

export const budgetCommand = new Command("budget")
  .description("Show the shared budget of a runtime state directory: limit, reserved, settled, and remaining")
  .addHelpText("after", `
Jobs reserve their estimate against the limit when they are accepted, and
settle it when they end: committed or confirmed when the work was billed,
released when it was not. Set the limit with: vibe policy set --max-spend <amount>.

Examples:
  $ vibe budget show
  $ vibe budget show --state-dir ./.vibe-runtime --json
`);

budgetCommand
  .command("show")
  .description("Show the shared budget: limit, reserved, settled, and remaining as decimal USD")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (options: { stateDir?: string }) => {
    const startedAt = Date.now();
    let result: Awaited<ReturnType<typeof executeBudgetShow>>;
    try {
      result = await executeBudgetShow(options.stateDir !== undefined ? { stateDir: options.stateDir } : {});
    } catch (error) {
      exitWithError(failureFromError(error, "budget show failed", { fallback: "general" }));
    }
    if (!result.success) exitWithError(result.failure);
    const { stateDir, budget, runtimeRunning } = result;
    if (isJsonMode()) {
      outputSuccess({ command: "budget show", startedAt, costUsd: 0, data: { stateDir, budget, runtimeRunning } });
      return;
    }
    console.log(`${chalk.bold("Budget")}  ${stateDir}`);
    console.log(`  limit      ${budget.limit === null ? "none" : `$${budget.limit}`}`);
    console.log(`  reserved   $${budget.reserved}`);
    console.log(`  settled    $${budget.settled}`);
    console.log(`  remaining  ${budget.remaining === null ? "no limit" : `$${budget.remaining}`}`);
    if (budget.limit === null) console.log(chalk.dim("  Set a limit with: vibe policy set --max-spend 10.00"));
  });

applyTiers(budgetCommand, { show: "free" });
