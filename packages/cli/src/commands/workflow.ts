/**
 * `vibe workflow`: declarative media workflows (`operation:` steps).
 *
 * `validate`, `plan` and `estimate` read a workflow file and need no
 * runtime: they make no provider request, start no job and write no file.
 * `inspect` and `list` read the job store directly, with or without a
 * runtime. `approve` and `reject` go to the running runtime, which owns
 * the run; only the CLI approves (there is no MCP tool for it). A workflow
 * runs with `vibe run <file>`, which shares these executors.
 *
 * The printers here are shared with `vibe run` on a workflow file.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess, usageError, type ExecutorFailure } from "./output.js";
import type { WorkflowRunRecord } from "../jobs/workflow-runs.js";
import { add, formatUsd, parseUsd } from "../policy/money.js";
import {
  executeWorkflowApprove,
  executeWorkflowEstimate,
  executeWorkflowInspect,
  executeWorkflowList,
  executeWorkflowPlan,
  executeWorkflowReject,
  executeWorkflowValidate,
  isRunEnded,
  waitForWorkflowRun,
  workflowApprovalNote,
  workflowRunFailure,
  type WorkflowEstimate,
  type WorkflowPlan,
  type WorkflowReceipt,
  type WorkflowStepView,
} from "../workflow/index.js";

/** How long `reject` waits for the runtime to end the run before it reports. */
const REJECT_SETTLE_MS = 10_000;

export const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";
export const INPUT_HELP = "Workflow input as name=value (repeatable); text is coerced to the input's declared type";

/** Run an executor; a thrown error (an unreadable store) exits with the structured error too. */
async function unwrap<T extends { success: true }>(label: string, fn: () => Promise<T | ExecutorFailure>): Promise<T> {
  let result: T | ExecutorFailure;
  try {
    result = await fn();
  } catch (error) {
    exitWithError(failureFromError(error, `${label} failed`, { fallback: "general" }));
  }
  if (!result.success) exitWithError(result.failure);
  return result;
}

/** Commander collector for a repeatable `--input name=value`. */
export function collectInput(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

/** `name=value` pairs as an inputs object; a pair with no name, no `=` or a repeated name is a usage error. */
export function parseInputs(pairs: string[] | undefined): Record<string, string> {
  const inputs: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const at = pair.indexOf("=");
    const name = at > 0 ? pair.slice(0, at).trim() : "";
    if (name.length === 0) exitWithError(usageError(`--input "${pair}" is not name=value.`, "Give each input as --input <name>=<value>."));
    if (Object.hasOwn(inputs, name)) exitWithError(usageError(`--input ${name} is given more than once.`, "Give each workflow input once."));
    inputs[name] = pair.slice(at + 1);
  }
  return inputs;
}

function colorStatus(status: string): string {
  if (status === "completed") return chalk.green(status);
  if (status === "failed" || status === "budget_stopped" || status === "rejected" || status === "unknown") return chalk.red(status);
  if (status === "waiting_approval") return chalk.magenta(status);
  if (status === "skipped" || status === "not_run") return chalk.dim(status);
  return chalk.cyan(status);
}

/** The plan: each step's dependencies, then the groups the steps run in. */
export function printPlan(plan: WorkflowPlan): void {
  console.log(chalk.bold(`  Workflow: ${plan.name}`));
  console.log(chalk.dim(`  ${plan.steps.length} steps, up to ${plan.parallelism} at once`));
  console.log();
  const width = Math.max(...plan.steps.map((step) => step.id.length));
  for (const step of plan.steps) {
    const needs = step.dependsOn.length > 0 ? step.dependsOn.join(", ") : "-";
    console.log(`  ${step.id.padEnd(width)}  ${step.operation.padEnd(16)}  ${chalk.dim(`needs: ${needs}`)}`);
  }
  console.log();
  plan.groups.forEach((group, index) => console.log(`  ${chalk.dim(`group ${index + 1}:`)} ${group.join(", ")}`));
}

/** The estimate: one line per step (operation, provider/model, cost or unknown), the total and the budget. */
export function printEstimate(estimate: WorkflowEstimate): void {
  console.log(chalk.bold(`  Workflow: ${estimate.name}`));
  console.log();
  const by = (step: WorkflowEstimate["steps"][number]) => (step.provider ? `${step.provider}${step.model ? `/${step.model}` : ""}` : "-");
  const width = Math.max(...estimate.steps.map((step) => step.id.length));
  const byWidth = Math.max(...estimate.steps.map((step) => by(step).length));
  estimate.steps.forEach((step, index) => {
    const cost = step.estimate.status === "estimated" && step.estimate.usd !== undefined ? `$${step.estimate.usd}` : chalk.yellow("unknown");
    const refusal = step.refusal ? chalk.red(`  policy would refuse: ${step.refusal.code}`) : "";
    console.log(`  ${chalk.dim(`${index + 1}.`)} ${chalk.bold(step.id.padEnd(width))}  ${step.operation.padEnd(16)}  ${by(step).padEnd(byWidth)}  ${cost}${refusal}`);
  });
  console.log();
  const bound = estimate.lowerBound ? chalk.yellow(`  (lower bound: ${estimate.unknownSteps.join(", ")} unknown)`) : "";
  console.log(`  Total: $${estimate.totalUsd}${bound}`);
  if (estimate.budget) {
    const verdict = estimate.budget.exceeded ? chalk.red("over budget: the run stops before the step that would cross it") : chalk.green("within budget");
    console.log(`  Budget: $${estimate.budget.usd}, ${verdict}`);
  } else {
    console.log(chalk.dim("  Budget: none set in the file (budget: { usd: \"<amount>\" } caps the run)"));
  }
}

/** What the run spent so far, from its receipt: confirmed plus committed, as a number for the envelope. */
export function receiptCostUsd(receipt: WorkflowReceipt | undefined): number {
  if (!receipt) return 0;
  return Number(formatUsd(add(parseUsd(receipt.totals.confirmedUsd), parseUsd(receipt.totals.committedUsd))));
}

/** A run's steps, from its receipt when it has ended, else from its record; the steps in `reused` (kept by a resume) are labeled. */
export function printRunSteps(receipt: WorkflowReceipt | undefined, run?: WorkflowRunRecord, reused: readonly string[] = []): void {
  const kept = (id: string) => (reused.includes(id) ? chalk.cyan(" (reused)") : "");
  if (receipt) {
    for (const step of receipt.steps) {
      const cost = step.cost.usd !== undefined ? chalk.dim(` $${step.cost.usd}`) : chalk.dim(" cost unknown");
      const job = step.jobId ? chalk.dim(` ${step.jobId}`) : "";
      console.log(`  ${colorStatus(step.status)} ${chalk.bold(step.id)} ${chalk.dim(step.operation)}${job}${cost}${kept(step.id)}`);
      for (const artifact of step.artifacts) console.log(chalk.dim(`      -> ${artifact.path}  sha256 ${artifact.sha256}`));
      if (step.error) console.log(chalk.red(`      ${step.error.code}: ${step.error.message}`));
    }
    return;
  }
  for (const [id, state] of Object.entries(run?.steps ?? {})) {
    const job = state.jobId ? chalk.dim(` ${state.jobId}`) : "";
    console.log(`  ${colorStatus(state.status)} ${chalk.bold(id)}${job}${kept(id)}`);
    if (state.error) console.log(chalk.red(`      ${state.error.code}: ${state.error.message}`));
  }
}

/** The receipt's totals and where the run's budget stands. */
export function printReceiptSummary(receipt: WorkflowReceipt): void {
  const { totals } = receipt;
  console.log();
  console.log(`  Receipt ${receipt.runId}: ${colorStatus(receipt.status)}, ${receipt.timing.durationMs} ms`);
  console.log(chalk.dim(`  estimated $${totals.estimatedUsd}, confirmed $${totals.confirmedUsd}, committed $${totals.committedUsd}`));
  if (totals.unknownSteps.length > 0) console.log(chalk.yellow(`  cost unknown for: ${totals.unknownSteps.join(", ")}`));
  if (receipt.budget.limit !== null) console.log(chalk.dim(`  budget $${receipt.budget.limit}, settled $${receipt.budget.settled}, remaining $${receipt.budget.remaining ?? "?"}`));
}

/** The commands that approve or reject a run waiting for approval, as next actions. */
export function approvalActions(run: WorkflowRunRecord): Array<Record<string, unknown>> {
  if (run.status !== "waiting_approval") return [];
  return [
    { label: "Approve the steps waiting for approval", command: `vibe workflow approve ${run.id}`, safeToAutoRun: false, requiresConfirmation: true },
    { label: "Reject them and end the run", command: `vibe workflow reject ${run.id}`, safeToAutoRun: false, requiresConfirmation: true },
  ];
}

function printNote(note: string | undefined): void {
  if (note) console.log(chalk.yellow(`\n${note}`));
}

function printStepView(step: WorkflowStepView): void {
  const job = step.jobId ? chalk.dim(` ${step.jobId}${step.jobState ? ` ${step.jobState}` : ""}${step.attempts !== undefined ? ` attempt ${step.attempts}` : ""}`) : "";
  const needs = step.dependsOn.length > 0 ? chalk.dim(` needs ${step.dependsOn.join(", ")}`) : "";
  console.log(`  ${colorStatus(step.status)} ${chalk.bold(step.id)} ${chalk.dim(step.operation)}${job}${needs}`);
  for (const output of step.outputs) console.log(chalk.dim(`      -> ${output.path}  sha256 ${output.sha256}`));
  if (step.supersededJobIds) console.log(chalk.dim(`      replaced by a resume: ${step.supersededJobIds.join(", ")}`));
  if (step.approval) console.log(chalk.dim(`      ${step.approval.decision} via ${step.approval.via} at ${step.approval.at}${step.approval.reason ? ` (${step.approval.reason})` : ""}`));
  if (step.error) console.log(chalk.red(`      ${step.error.code}: ${step.error.message}`));
}

interface FileOptions {
  input?: string[];
  stateDir?: string;
}

function source(file: string, options: FileOptions) {
  return {
    file,
    cwd: process.cwd(),
    via: "cli" as const,
    inputs: parseInputs(options.input),
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
  };
}

export const workflowCommand = new Command("workflow")
  .description("Validate, plan, estimate, inspect and approve declarative media workflows")
  .addHelpText("after", `
A workflow file has "version: 1", optional inputs and budget, and steps that
each name a contract operation (see vibe capability list) or "approval".
Steps reference inputs and earlier outputs with \${{ inputs.<name> }} and
\${{ steps.<id>.output }}. Run one with: vibe run <file> (the local runtime
must be running: vibe runtime start). validate, plan and estimate need no
runtime and make no provider request; validate also checks the steps that
depend on no other step as their jobs would be checked (policy, input
files, an existing output, a video provider's key), which a run start
does too.

Examples:
  $ vibe workflow validate docs/examples/workflows/mock-image-to-video.yaml --json
  $ vibe workflow plan docs/examples/workflows/mock-image-to-video.yaml
  $ vibe workflow estimate docs/examples/workflows/mock-image-to-video.yaml --input prompt="a red kite"
  $ vibe run docs/examples/workflows/mock-image-to-video.yaml --json
  $ vibe workflow list --json
  $ vibe workflow inspect wf_abc123
  $ vibe workflow approve wf_abc123 --wait
  $ vibe workflow reject wf_abc123 --reason "wrong framing"
`);

workflowCommand
  .command("validate")
  .description("Check a workflow file and its inputs (schema, references, cycles, artifact types, paths), and its first steps as their jobs would be checked (policy, files, key), before anything runs")
  .argument("<file>", "Workflow YAML file")
  .option("--input <name=value>", INPUT_HELP, collectInput)
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (file: string, options: FileOptions) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow validate", () => executeWorkflowValidate(source(file, options)));
    if (isJsonMode()) {
      const { name, version, sourcePath, workflow, inputs, plan } = result;
      outputSuccess({ command: "workflow validate", startedAt, costUsd: 0, data: { valid: true, name, version, sourcePath, workflow, inputs, plan } });
      return;
    }
    console.log(chalk.green(`  ${result.name}: valid (version ${result.version}, ${result.workflow.steps.length} steps)`));
  });

workflowCommand
  .command("plan")
  .description("Show each step's dependencies and the groups the steps run in")
  .argument("<file>", "Workflow YAML file")
  .option("--input <name=value>", INPUT_HELP, collectInput)
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (file: string, options: FileOptions) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow plan", () => executeWorkflowPlan(source(file, options)));
    if (isJsonMode()) {
      outputSuccess({ command: "workflow plan", startedAt, costUsd: 0, data: { sourcePath: result.sourcePath, plan: result.plan } });
      return;
    }
    printPlan(result.plan);
  });

workflowCommand
  .command("estimate")
  .description("Estimate each step's cost and the total from the model catalog; no request, no job, no file")
  .argument("<file>", "Workflow YAML file")
  .option("--input <name=value>", INPUT_HELP, collectInput)
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (file: string, options: FileOptions) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow estimate", () => executeWorkflowEstimate(source(file, options)));
    if (isJsonMode()) {
      // Estimating spends nothing; the estimate is in data.
      outputSuccess({ command: "workflow estimate", startedAt, costUsd: 0, data: { sourcePath: result.sourcePath, plan: result.plan, estimate: result.estimate } });
      return;
    }
    printEstimate(result.estimate);
  });

workflowCommand
  .command("inspect")
  .description("Show a workflow run step by step: status, job, outputs, errors and its receipt; no runtime needed")
  .argument("<runId>", "Workflow run id (wf_...)")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (runId: string, options: { stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow inspect", () => executeWorkflowInspect({ runId, ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}) }));
    const { run, steps, stateDir, runtimeRunning, note } = result;
    if (isJsonMode()) {
      const nextActions = approvalActions(run);
      outputSuccess({
        command: "workflow inspect",
        startedAt,
        costUsd: 0,
        data: { run, steps, stateDir, runtimeRunning, ...(note ? { note } : {}), ...(nextActions.length > 0 ? { nextActions } : {}) },
      });
      return;
    }
    console.log(`${chalk.bold(run.id)}  ${run.name}  ${colorStatus(run.status)}`);
    if (run.error) console.log(chalk.red(`  ${run.error.code}: ${run.error.message}`));
    for (const step of steps) printStepView(step);
    if (run.receipt) printReceiptSummary(run.receipt as unknown as WorkflowReceipt);
    const waiting = workflowApprovalNote(run);
    if (waiting) console.log(chalk.magenta(`\n${waiting}`));
    printNote(note);
  });

workflowCommand
  .command("list")
  .description("List workflow runs, optionally only those in one status; no runtime needed")
  .option("--status <status>", "Only runs in this status: running, waiting_approval, completed, failed, budget_stopped, rejected")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (options: { status?: string; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow list", () =>
      executeWorkflowList({
        ...(options.status !== undefined ? { status: options.status } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    if (isJsonMode()) {
      const { runs, stateDir, runtimeRunning, note } = result;
      outputSuccess({ command: "workflow list", startedAt, costUsd: 0, data: { runs, stateDir, runtimeRunning, ...(note ? { note } : {}) } });
      return;
    }
    if (result.runs.length === 0) console.log(chalk.dim(`No workflow runs${options.status ? ` in status ${options.status}` : ""} in ${result.stateDir}.`));
    for (const run of result.runs) {
      console.log(`${run.id}  ${run.name}  ${colorStatus(run.status)}  ${chalk.dim(run.createdAt)}`);
      if (run.error) console.log(chalk.red(`  ${run.error.code}: ${run.error.message}`));
    }
    printNote(result.note);
  });

workflowCommand
  .command("approve")
  .description("Approve the steps of a run waiting for approval (CLI only); the runtime then runs what follows")
  .argument("<runId>", "Workflow run id (wf_...)")
  .option("--step <id>", "Approve only this step")
  .option("--wait", "Wait until the run ends or waits for approval again, and print its receipt")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (runId: string, options: { step?: string; wait?: boolean; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow approve", () =>
      executeWorkflowApprove({
        runId,
        via: "cli",
        ...(options.step !== undefined ? { step: options.step } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    let run = result.run;
    if (options.wait) {
      ({ run } = await waitForWorkflowRun(result.stateDir, run));
      if (isRunEnded(run.status) && run.status !== "completed") exitWithError(workflowRunFailure(run, result.stateDir).failure);
    }
    const receipt = run.receipt as unknown as WorkflowReceipt | undefined;
    const note = workflowApprovalNote(run);
    if (isJsonMode()) {
      const nextActions = approvalActions(run);
      outputSuccess({
        command: "workflow approve",
        startedAt,
        costUsd: receiptCostUsd(receipt),
        data: {
          runId: run.id,
          status: run.status,
          approved: result.steps,
          run,
          stateDir: result.stateDir,
          ...(receipt ? { receipt } : {}),
          ...(note ? { note } : {}),
          ...(nextActions.length > 0 ? { nextActions } : {}),
        },
      });
      return;
    }
    console.log(`Approved ${result.steps.map((id) => `"${id}"`).join(", ")} of ${chalk.bold(run.id)}: ${colorStatus(run.status)}`);
    if (options.wait) {
      printRunSteps(receipt, run);
      if (receipt) printReceiptSummary(receipt);
    } else {
      console.log(chalk.dim(`  Follow it with: vibe workflow inspect ${run.id}${options.stateDir ? ` --state-dir ${result.stateDir}` : ""}`));
    }
    if (note) console.log(chalk.magenta(`\n${note}`));
  });

workflowCommand
  .command("reject")
  .description("Reject the steps of a run waiting for approval; the run ends rejected without running what follows")
  .argument("<runId>", "Workflow run id (wf_...)")
  .option("--step <id>", "Reject only this step")
  .option("--reason <text>", "Why the run is rejected; recorded on the step")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (runId: string, options: { step?: string; reason?: string; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await unwrap("workflow reject", () =>
      executeWorkflowReject({
        runId,
        via: "cli",
        ...(options.step !== undefined ? { step: options.step } : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    const { steps, stateDir } = result;
    // The runtime ends the run on its next pass; read it until it has, briefly.
    let run = result.run;
    const deadline = Date.now() + REJECT_SETTLE_MS;
    while (!isRunEnded(run.status) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
      const read = await executeWorkflowInspect({ runId: run.id, stateDir });
      if (read.success) run = read.run;
    }
    if (isJsonMode()) {
      outputSuccess({ command: "workflow reject", startedAt, costUsd: 0, data: { runId: run.id, status: run.status, rejected: steps, run, stateDir } });
      return;
    }
    console.log(`Rejected ${steps.map((id) => `"${id}"`).join(", ")} of ${chalk.bold(run.id)}: ${colorStatus(run.status)}`);
  });

applyTiers(workflowCommand, { validate: "free", plan: "free", estimate: "free", inspect: "free", list: "free", approve: "free", reject: "free" });
