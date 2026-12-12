/**
 * `vibe run` command - Execute declarative YAML video pipelines.
 *
 * Video as Code: define reproducible, shareable video workflows in YAML.
 * Each step maps to an existing CLI command's execute function.
 *
 * The same command runs a workflow file (`version: 1`, steps that name a
 * contract `operation`): the file is told apart before the legacy loader
 * reads it, and a workflow goes to the local runtime as durable jobs
 * (see `workflow/`). A legacy `action:` pipeline goes down the legacy path
 * unchanged, whatever its `version` says.
 *
 * Usage:
 *   vibe run pipeline.yaml
 *   vibe run pipeline.yaml --dry-run
 *   vibe run pipeline.yaml --resume
 *   vibe run pipeline.yaml -o ./output/
 *   vibe run workflow.yaml --input prompt="a red kite" --json
 */

import { existsSync } from "node:fs";
import { Command } from "commander";
import chalk from "chalk";
import ora from "ora";
import { loadPipeline, executePipeline, pipelineCost } from "../pipeline/index.js";
import type { PipelineBudget } from "../pipeline/types.js";
import { outputSuccess, exitWithError, generalError, usageError, type StructuredError } from "./output.js";
import { loadEnv } from "../utils/api-key.js";
import { executeWorkflowEstimate, executeWorkflowRun, loadWorkflow, type WorkflowReceipt } from "../workflow/index.js";
import {
  STATE_DIR_HELP,
  approvalActions,
  collectInput,
  parseInputs,
  printEstimate,
  printReceiptSummary,
  printRunSteps,
  receiptCostUsd,
} from "./workflow.js";

/** Options only a workflow file takes; with a legacy pipeline they are a usage error. */
const WORKFLOW_ONLY_OPTIONS: Array<[key: string, flag: string]> = [
  ["input", "--input"],
  ["runId", "--run-id"],
  ["stateDir", "--state-dir"],
];

/** Options only a legacy pipeline takes; a workflow file states these in the file, or has no use for them. */
const LEGACY_ONLY_OPTIONS: Array<[key: string, flag: string, why: string]> = [
  ["output", "--output", "a workflow step writes where its output parameter says, relative to the working directory"],
  ["failFast", "--fail-fast", "a workflow stops at the first step that fails"],
  ["budgetUsd", "--budget-usd", "a workflow sets its budget in the file: budget: { usd: \"<amount>\" }"],
  ["budgetTokens", "--budget-tokens", "a workflow budget is in USD, set in the file"],
  ["maxErrors", "--max-errors", "a workflow stops at the first step that fails"],
  ["effort", "--effort", "workflow steps are contract operations with no LLM effort level"],
];

type FileFormat = { format: "legacy" } | { format: "workflow" } | { format: "refused"; failure: StructuredError };

/**
 * Tell a workflow file from a legacy pipeline. A missing or unreadable
 * file, YAML that does not parse and a file with no steps are left to the
 * legacy loader, so its errors stay what they were.
 */
async function fileFormat(path: string): Promise<FileFormat> {
  if (!existsSync(path)) return { format: "legacy" };
  try {
    const loaded = await loadWorkflow(path);
    if (!loaded.ok) return { format: "refused", failure: loaded.failure };
    return { format: loaded.format };
  } catch {
    return { format: "legacy" };
  }
}

/** Run (or dry-run) a workflow file through the runtime; legacy-only options are refused. */
async function runWorkflowFile(path: string, options: Record<string, unknown>, startedAt: number, isJson: boolean): Promise<void> {
  for (const [key, flag, why] of LEGACY_ONLY_OPTIONS) {
    if (options[key] !== undefined) exitWithError(usageError(`${flag} applies to legacy pipelines, not to a workflow file: ${why}.`, `Run the workflow without ${flag}.`));
  }
  if (options.runId !== undefined && !options.resume) {
    exitWithError(usageError("--run-id picks the run --resume continues.", `Add --resume, or drop --run-id: vibe run ${path} --resume --run-id ${String(options.runId)}`));
  }
  const inputs = parseInputs(options.input as string[] | undefined);
  const base = {
    file: path,
    cwd: process.cwd(),
    via: "cli" as const,
    inputs,
    ...(typeof options.stateDir === "string" ? { stateDir: options.stateDir } : {}),
  };

  if (options.dryRun) {
    const result = await executeWorkflowEstimate(base);
    if (!result.success) exitWithError(result.failure);
    const { estimate, plan, sourcePath } = result;
    if (isJson) {
      outputSuccess({
        command: "run",
        startedAt,
        dryRun: true,
        costUsd: Number(estimate.totalUsd),
        data: {
          format: "workflow",
          name: estimate.name,
          sourcePath,
          steps: estimate.steps,
          totalUsd: estimate.totalUsd,
          lowerBound: estimate.lowerBound,
          unknownSteps: estimate.unknownSteps,
          budget: estimate.budget,
          plan,
        },
      });
      return;
    }
    console.log();
    printEstimate(estimate);
    console.log();
    plan.groups.forEach((group, index) => console.log(chalk.dim(`  group ${index + 1}: ${group.join(", ")}`)));
    console.log();
    console.log(chalk.dim("  Run without --dry-run to execute (the local runtime must be running: vibe runtime start)."));
    return;
  }

  const spinner = !isJson ? ora(options.resume ? "Resuming workflow..." : "Running workflow...").start() : null;
  const result = await executeWorkflowRun({
    ...base,
    ...(options.resume ? { resume: true } : {}),
    ...(typeof options.runId === "string" ? { runId: options.runId } : {}),
  });
  spinner?.stop();
  if (!result.success) {
    const receipt = result.failure.data?.receipt as WorkflowReceipt | undefined;
    if (!isJson && receipt) {
      console.log();
      printRunSteps(receipt, undefined, result.failure.data?.reusedSteps as string[] | undefined);
      printReceiptSummary(receipt);
      console.log();
    }
    exitWithError(result.failure);
  }
  const { run, resumed, reusedSteps, stateDir, receipt, note, waitTimedOut } = result;
  const nextActions = approvalActions(run);
  if (isJson) {
    outputSuccess({
      command: "run",
      startedAt,
      costUsd: receiptCostUsd(receipt),
      data: {
        format: "workflow",
        runId: run.id,
        name: run.name,
        status: run.status,
        resumed,
        ...(reusedSteps ? { reusedSteps } : {}),
        stateDir,
        ...(receipt ? { receipt } : {}),
        run,
        ...(note ? { note } : {}),
        ...(nextActions.length > 0 ? { nextActions } : {}),
        ...(waitTimedOut ? { waitTimedOut } : {}),
      },
    });
    return;
  }
  console.log();
  console.log(chalk.bold.cyan(`  Workflow: ${run.name}`) + chalk.dim(`  ${run.id}${resumed ? " (resumed)" : ""}`));
  console.log(chalk.dim("  " + "─".repeat(50)));
  printRunSteps(receipt, run, reusedSteps);
  if (receipt) printReceiptSummary(receipt);
  if (note) console.log(chalk.magenta(`\n  ${note}`));
  console.log();
}

export const runCommand = new Command("run")
  .description("Execute a YAML video pipeline (Video as Code)")
  .argument("<pipeline>", "Path to pipeline YAML file")
  .option("-o, --output <dir>", "Output directory for step results")
  .option("--dry-run", "Validate and show execution plan without running")
  .option("--resume", "Resume from last checkpoint (skip completed steps)")
  .option("--fail-fast", "Stop on first failed step (default: continue)")
  .option("--budget-usd <n>", "Abort if upper-bound cost estimate exceeds this USD amount", parseFloat)
  .option("--budget-tokens <n>", "Abort if provider token usage exceeds this count", parseInt)
  .option("--max-errors <n>", "Abort if failed step count exceeds this", parseInt)
  .option("--effort <level>", "LLM effort level: low|medium|high|xhigh (Opus 4.7)")
  .option("--input <name=value>", "Workflow files: an input as name=value (repeatable), coerced to its declared type", collectInput)
  .option("--run-id <id>", "Workflow files: the run --resume continues (default: the newest run of the file in this directory)")
  .option("--state-dir <dir>", `Workflow files: ${STATE_DIR_HELP}`)
  .option("--json", "Output results as JSON")
  .addHelpText("after", `
Examples:
  $ vibe run my-pipeline.yaml
  $ vibe run my-pipeline.yaml --dry-run
  $ vibe run my-pipeline.yaml --resume -o ./output/
  $ vibe run my-pipeline.yaml --fail-fast
  $ vibe run my-pipeline.yaml --budget-usd 5 --max-errors 2
  $ vibe run my-pipeline.yaml --effort xhigh

Pipeline YAML format:
  name: my-video
  budget:              # optional - executor aborts when exceeded
    costUsd: 5.00
    maxToolErrors: 3
  effort: xhigh        # optional - Opus 4.7 Task Budgets
  steps:
    - id: image
      action: generate-image
      prompt: "sunset over mountains"
      output: backdrop.png
    - id: video
      action: generate-video
      prompt: "camera push in"
      image: $image.output
      duration: 10
      output: scene.mp4

Variable references: $step_id.output, $step_id.data.field, \${ENV_VAR}

Workflow files (version: 1, steps that name an operation):
  A file whose steps name a contract operation (vibe capability list) is a
  workflow. It runs on the local runtime as durable jobs, so start it first:
  vibe runtime start. --dry-run needs no runtime and makes no request.

  version: 1
  name: mock-image-to-video
  inputs:
    prompt: { type: string, default: "a paper boat at dawn" }
  budget: { usd: "0.50" }
  steps:
    - id: still
      operation: image.generate
      params: { provider: mock, prompt: "\${{ inputs.prompt }}", output: still.png }
    - id: clip
      operation: video.generate
      params: { provider: mock, prompt: "\${{ inputs.prompt }}", image: "\${{ steps.still.output }}", output: clip.mp4 }
    - id: final
      operation: media.transcode
      params: { input: "\${{ steps.clip.output }}", output: final.mp4 }

  References: \${{ inputs.<name> }}, \${{ steps.<id>.output }}, \${{ steps.<id>.result.<key> }}
  (environment variables are never read). A step with operation: approval
  pauses the run until: vibe workflow approve <runId>.

  $ vibe run docs/examples/workflows/mock-image-to-video.yaml --dry-run
  $ vibe run docs/examples/workflows/mock-image-to-video.yaml --input prompt="a red kite" --json
  $ vibe run docs/examples/workflows/mock-image-to-video.yaml --resume --run-id wf_abc123
  $ vibe workflow inspect wf_abc123

Cost: Depends on steps. Use --dry-run to preview before executing.
Run 'vibe schema run' for structured parameter info.
`)
  .action(async (pipelinePath: string, options) => {
    const startedAt = Date.now();
    const detected = await fileFormat(pipelinePath);
    if (detected.format === "refused") exitWithError(detected.failure);
    if (detected.format === "workflow") {
      await runWorkflowFile(pipelinePath, options, startedAt, Boolean(options.json || process.env.VIBE_JSON_OUTPUT === "1"));
      return;
    }
    for (const [key, flag] of WORKFLOW_ONLY_OPTIONS) {
      if (options[key] !== undefined) {
        exitWithError(usageError(`${flag} applies to workflow files (steps that name an operation), not to a legacy pipeline.`, `Run the pipeline without ${flag}.`));
      }
    }
    // Pipeline steps call execute*() functions directly (not CLI actions),
    // so we must ensure .env is loaded before executor dispatches steps.
    loadEnv();
    const isJson = options.json || process.env.VIBE_JSON_OUTPUT === "1";

    // Build CLI budget override from flags (merged with manifest.budget in executor)
    const cliBudget: PipelineBudget = {};
    if (typeof options.budgetUsd === "number") cliBudget.costUsd = options.budgetUsd;
    if (typeof options.budgetTokens === "number") cliBudget.tokens = options.budgetTokens;
    if (typeof options.maxErrors === "number") cliBudget.maxToolErrors = options.maxErrors;
    const hasBudgetFlag = Object.keys(cliBudget).length > 0;

    if (options.effort && !["low", "medium", "high", "xhigh"].includes(options.effort)) {
      exitWithError(usageError(
        `Invalid --effort level: ${options.effort}`,
        "Use one of: low, medium, high, xhigh",
      ));
    }

    try {
      // Load and validate pipeline. A bad manifest is the caller's to fix.
      const manifest = await loadPipeline(pipelinePath).catch((error: unknown) =>
        exitWithError(usageError(error instanceof Error ? error.message : String(error))),
      );
      if (options.effort) manifest.effort = options.effort;

      if (!isJson) {
        console.log();
        console.log(chalk.bold.cyan(`  Pipeline: ${manifest.name}`));
        if (manifest.description) console.log(chalk.dim(`  ${manifest.description}`));
        console.log(chalk.dim(`  ${manifest.steps.length} steps`));
        if (manifest.effort) console.log(chalk.dim(`  effort: ${manifest.effort}`));
        console.log(chalk.dim("  " + "─".repeat(50)));
        console.log();
      }

      // Dry run
      if (options.dryRun) {
        const result = await executePipeline(manifest, {
          dryRun: true,
          outputDir: options.output,
          budget: hasBudgetFlag ? cliBudget : undefined,
        });

        if (isJson) {
          outputSuccess({
            command: "run",
            startedAt,
            dryRun: true,
            costUsd: pipelineCost(result).costUsd,
            data: {
              name: manifest.name,
              steps: result.steps.map(s => ({ id: s.id, action: s.action, estimatedCost: (s.data as Record<string, unknown>)?.estimatedCost })),
              totalSteps: result.totalSteps,
              budget: result.budget,
            },
          });
        } else {
          console.log(chalk.bold("  Execution Plan:"));
          console.log();
          // Sum per-step estimates for the human-readable rollup. The
          // strings come back as `≤$X.XX` from the executor; parse the
          // numeric part to total. Free steps have no estimate and
          // contribute 0.
          let totalMax = 0;
          for (let i = 0; i < result.steps.length; i++) {
            const step = result.steps[i];
            const est = (step.data as Record<string, unknown>)?.estimatedCost;
            if (typeof est === "string") {
              const m = est.match(/\$([\d.]+)/);
              if (m) totalMax += parseFloat(m[1]);
            }
            const costTag = est ? chalk.dim(` ~${est}`) : "";
            console.log(`  ${chalk.dim(`${i + 1}.`)} ${chalk.bold(step.id)} ${chalk.dim(`→ ${step.action}`)}${costTag}`);
          }
          if (totalMax > 0) {
            console.log();
            console.log(chalk.dim(`  Total upper-bound: $${totalMax.toFixed(2)}`) + chalk.dim(`  (sum of per-step ceilings)`));
          }
          if (result.budget) {
            // Budget came from manifest or --budget-usd; show ceiling + status.
            if (result.budget.abortedBy) {
              console.log(chalk.yellow(`  ⚠ Budget ceiling exceeded (${result.budget.abortedBy}) - execution will abort.`));
            }
          } else if (totalMax > 0) {
            console.log(chalk.dim(`  Tip: cap with --budget-usd ${Math.ceil(totalMax)} to abort if cost exceeds the estimate.`));
          }
          console.log();
          console.log(chalk.dim("  Run without --dry-run to execute."));
        }
        return;
      }

      // Execute pipeline
      const spinner = !isJson ? ora("Starting pipeline...").start() : null;

      const result = await executePipeline(manifest, {
        outputDir: options.output,
        resume: options.resume,
        failFast: options.failFast,
        budget: hasBudgetFlag ? cliBudget : undefined,
      });

      spinner?.stop();

      const report = {
        name: result.name,
        error: result.error,
        completedSteps: result.completedSteps,
        totalSteps: result.totalSteps,
        totalDuration: result.totalDuration,
        outputDir: result.outputDir,
        budget: result.budget,
        steps: result.steps.map(s => ({
          id: s.id,
          action: s.action,
          success: s.success,
          output: s.output,
          duration: s.duration,
          error: s.error,
          costUsd: s.costUsd,
          ...(s.costEstimated ? { costEstimated: true } : {}),
          data: s.data,
        })),
      };
      const cost = pipelineCost(result);
      // A run with a failed step is a failure: structured error, exit 1,
      // with the per-step report attached so nothing needs a second call.
      const failure = result.success ? undefined : {
        ...generalError(
          result.error ?? `${result.steps.filter(s => !s.success).length} of ${result.totalSteps} steps failed: ${result.steps.find(s => !s.success)?.error ?? "unknown error"}`,
          "Fix the failed step, then rerun with --resume to skip the steps that finished.",
        ),
        retryWith: [`vibe run ${pipelinePath} --resume`],
        data: report,
      };

      if (isJson) {
        if (failure) exitWithError(failure);
        outputSuccess({ command: "run", startedAt, costUsd: cost.costUsd, costEstimated: cost.estimated, data: report });
      } else {
        console.log();
        for (const step of result.steps) {
          const icon = step.success ? chalk.green("✓") : chalk.red("✗");
          const time = step.duration ? chalk.dim(` (${(step.duration / 1000).toFixed(1)}s)`) : "";
          const output = step.output ? chalk.dim(` → ${step.output}`) : "";
          console.log(`  ${icon} ${step.id}${time}${output}`);
          if (!step.success && step.error) {
            console.log(`    ${chalk.red(step.error)}`);
          }
        }

        console.log();
        console.log(chalk.dim("  " + "─".repeat(50)));
        console.log(`  ${chalk.bold(`${result.completedSteps}/${result.totalSteps} steps completed`)}${result.success ? chalk.green(" ✓") : ""}`);
        if (result.error) {
          console.log(chalk.red(`  ${result.error}`));
        }
        if (result.totalDuration) {
          console.log(chalk.dim(`  Total: ${(result.totalDuration / 1000).toFixed(1)}s`));
        }
        if (result.budget) {
          console.log(chalk.dim(`  Est. spent: $${result.budget.estimatedCostUsd.toFixed(2)}${result.budget.tokensUsed ? ` · ${result.budget.tokensUsed} tokens` : ""} · ${result.budget.toolErrors} errors`));
          if (result.budget.abortedBy) {
            console.log(chalk.yellow(`  ⚠ Aborted by budget: ${result.budget.abortedBy}`));
          }
        }
        if (result.outputDir) {
          console.log(chalk.dim(`  Output: ${result.outputDir}`));
        }
        console.log();

        if (failure) exitWithError(failure);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      exitWithError(generalError(msg));
    }
  });
