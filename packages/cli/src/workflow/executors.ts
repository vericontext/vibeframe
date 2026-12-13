/**
 * The workflow executors behind `vibe workflow`, `vibe run` on a workflow
 * file, and their MCP tools.
 *
 * Validate, plan and estimate need no runtime: they read the file, check
 * it and price it, and make no provider request, start no job and write no
 * file. Run, approve and reject go to the running runtime, which owns the
 * run (the runtime validates the definition again, since a client is not
 * trusted); run then waits by reading the job store read-only, as
 * `job submit --wait` does, so a client that exits changes nothing.
 * Inspect and list fold the journal read-only and answer with or without a
 * runtime, saying so when a run is open and nothing advances it.
 *
 * `workspace` scopes an executor to one directory, as the job tools do for
 * MCP: a workflow file outside it is refused, and a run started from
 * elsewhere is reported as not found.
 */

import { resolve } from "node:path";

import { executorFailure, usageError, workflowError, type ExecutorFailure, type WorkflowErrorCode } from "../commands/output.js";
import { runtimeLiveness } from "../jobs/lock.js";
import { resolveStateDir } from "../jobs/paths.js";
import type { Job, JobVia } from "../jobs/store.js";
import { WORKFLOW_RUN_STATUSES, type WorkflowRunError, type WorkflowRunRecord, type WorkflowRunStatus, type WorkflowStepApproval, type WorkflowStepStatus } from "../jobs/workflow-runs.js";
import { callRuntime, probeNonce, runtimeStartHint } from "../runtime/client.js";
import { readStore, type StateDirOption, type WorkspaceScope } from "../runtime/executors.js";
import { staysInside } from "../utils/path-confine.js";
import { estimateWorkflow, type WorkflowEstimate } from "./estimate.js";
import { loadWorkflow } from "./load.js";
import { isRunEnded } from "./orchestrator.js";
import { planWorkflow, type WorkflowPlan } from "./plan.js";
import type { WorkflowReceipt } from "./receipt.js";
import type { NormalizedWorkflow, StepOperation, ValidatedWorkflow } from "./types.js";
import { validateSteps, validateWorkflow } from "./validate.js";

const DEFAULT_WAIT_POLL_MS = 500;

/** Where a workflow comes from: a file (relative to `cwd`) or an already parsed definition. */
export interface WorkflowSourceOptions extends StateDirOption, WorkspaceScope {
  file?: string;
  definition?: unknown;
  /** Input values; text is coerced to each input's declared type. */
  inputs?: Record<string, unknown>;
  /** Relative paths in the file, the definition and the inputs resolve against this directory. */
  cwd: string;
  via: JobVia;
}

type Loaded = { ok: true; definition: unknown; sourcePath: string | null } | { ok: false; failure: ExecutorFailure };

async function loadSource(options: WorkflowSourceOptions): Promise<Loaded> {
  if (options.file === undefined) {
    if (options.definition === undefined) return { ok: false, failure: executorFailure(usageError("Give a workflow file or a workflow definition.")) };
    return { ok: true, definition: options.definition, sourcePath: null };
  }
  const path = resolve(options.cwd, options.file);
  if (options.workspace !== undefined && !staysInside(path, options.workspace)) {
    return {
      ok: false,
      failure: executorFailure(
        workflowError("WORKFLOW_PATH_OUTSIDE_ROOT", `The workflow file ${options.file} is outside the workspace (${options.workspace}).`, "Use a workflow file inside the workspace.", {
          path: options.file,
        }),
      ),
    };
  }
  const loaded = await loadWorkflow(path);
  if (!loaded.ok) return { ok: false, failure: executorFailure(loaded.failure) };
  if (loaded.format === "legacy") {
    const why =
      loaded.reason === "action-steps"
        ? "it is a legacy pipeline (its steps name an action, not an operation); check it with: vibe run <file> --dry-run"
        : loaded.reason === "no-steps"
          ? "it has no steps"
          : `it is not YAML a workflow can read (${loaded.message ?? "parse error"})`;
    return {
      ok: false,
      failure: executorFailure(workflowError("WORKFLOW_INVALID", `${options.file} is not a workflow: ${why}.`, "A workflow file has version: 1 and steps that each name an operation.", { path: options.file })),
    };
  }
  return { ok: true, definition: loaded.definition, sourcePath: path };
}

async function validated(options: WorkflowSourceOptions): Promise<{ ok: true; validated: ValidatedWorkflow; definition: unknown; sourcePath: string | null; stateDir: string } | { ok: false; failure: ExecutorFailure }> {
  const loaded = await loadSource(options);
  if (!loaded.ok) return loaded;
  const stateDir = resolveStateDir(options.stateDir);
  const checked = await validateWorkflow(loaded.definition, options.inputs ?? {}, { cwd: resolve(options.cwd), via: options.via, stateDir });
  if (!checked.ok) return { ok: false, failure: executorFailure(checked.failure) };
  return { ok: true, validated: checked.validated, definition: loaded.definition, sourcePath: loaded.sourcePath, stateDir };
}

// ── validate, plan, estimate (no runtime) ──────────────────────────────────

export interface WorkflowValidateResult {
  success: true;
  name: string;
  version: string;
  sourcePath: string | null;
  /** The checked definition, dependencies worked out. */
  workflow: NormalizedWorkflow;
  /** The input values the run would use: defaults applied, file inputs as absolute paths. */
  inputs: Record<string, unknown>;
  plan: WorkflowPlan;
}

/**
 * Check a workflow and its inputs before anything runs: the definition,
 * then the contract's own checks on the steps that depend on no other
 * step (`validateSteps`: policy, paths, inputs, outputs, key), so a refusal
 * the first job would get is reported here, with its step named.
 */
export async function executeWorkflowValidate(options: WorkflowSourceOptions): Promise<WorkflowValidateResult | ExecutorFailure> {
  const checked = await validated(options);
  if (!checked.ok) return checked.failure;
  const contract = await validateSteps(checked.validated, { cwd: resolve(options.cwd), via: options.via, stateDir: checked.stateDir });
  if (!contract.ok) return executorFailure(contract.failure);
  const { workflow, inputs } = checked.validated;
  return { success: true, name: workflow.name, version: workflow.version, sourcePath: checked.sourcePath, workflow, inputs, plan: planWorkflow(workflow) };
}

export interface WorkflowPlanResult {
  success: true;
  sourcePath: string | null;
  plan: WorkflowPlan;
}

/** Each step's dependencies and the groups the steps run in. */
export async function executeWorkflowPlan(options: WorkflowSourceOptions): Promise<WorkflowPlanResult | ExecutorFailure> {
  const checked = await validated(options);
  if (!checked.ok) return checked.failure;
  return { success: true, sourcePath: checked.sourcePath, plan: planWorkflow(checked.validated.workflow) };
}

export interface WorkflowEstimateResult {
  success: true;
  sourcePath: string | null;
  plan: WorkflowPlan;
  estimate: WorkflowEstimate;
}

/** What each step and the whole workflow are expected to cost; no request, no job, no file. */
export async function executeWorkflowEstimate(options: WorkflowSourceOptions): Promise<WorkflowEstimateResult | ExecutorFailure> {
  const checked = await validated(options);
  if (!checked.ok) return checked.failure;
  const estimated = await estimateWorkflow(checked.validated, { cwd: resolve(options.cwd), via: options.via, stateDir: checked.stateDir });
  if (!estimated.ok) return executorFailure(estimated.failure);
  return { success: true, sourcePath: checked.sourcePath, plan: planWorkflow(checked.validated.workflow), estimate: estimated.estimate };
}

// ── run ────────────────────────────────────────────────────────────────────

export interface WorkflowRunOptions extends WorkflowSourceOptions {
  /** Continue the newest run of this workflow in `cwd` (or `runId`) instead of starting one. */
  resume?: boolean;
  runId?: string;
  /** Wait until the run ends or waits for approval (reading the store). Default true. */
  wait?: boolean;
  /** How long `wait` waits. Default: no limit. */
  waitTimeoutMs?: number;
  /** How often `wait` re-reads the store. Default 500 ms. */
  waitPollMs?: number;
}

export interface WorkflowRunResult {
  success: true;
  run: WorkflowRunRecord;
  /** True when a resume continued the run; false when it found nothing to continue (completed, or still running). */
  resumed: boolean;
  /** On a resume that continued the run: the completed steps it kept rather than ran again, in plan order. */
  reusedSteps?: string[];
  stateDir: string;
  /** The workflow receipt, once the run has ended. */
  receipt?: WorkflowReceipt;
  /** Set when the run waits for approval, with the command that approves it. */
  note?: string;
  /** Set when `wait` ran out of time before the run ended. */
  waitTimedOut?: boolean;
}

const RUN_FAILURE_CODES: ReadonlySet<string> = new Set<WorkflowErrorCode>(["WORKFLOW_BUDGET_EXCEEDED", "WORKFLOW_STEP_FAILED", "WORKFLOW_REJECTED"]);

/**
 * Wait, reading the store read-only, until a run ends or waits for
 * approval, or `timeoutMs` passes (default: no limit).
 */
export async function waitForWorkflowRun(
  stateDir: string,
  start: WorkflowRunRecord,
  options: { pollMs?: number; timeoutMs?: number } = {},
): Promise<{ run: WorkflowRunRecord; waitTimedOut: boolean }> {
  const pollMs = options.pollMs ?? DEFAULT_WAIT_POLL_MS;
  const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : Infinity;
  let run = start;
  for (;;) {
    run = readStore(stateDir, (store) => store.getWorkflowRun(run.id)) ?? run;
    if (isRunEnded(run.status) || run.status === "waiting_approval") return { run, waitTimedOut: false };
    if (Date.now() >= deadline) return { run, waitTimedOut: true };
    await new Promise((done) => setTimeout(done, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

/** The structured failure of a run that ended without completing, carrying its receipt (and, after a resume, the steps it kept). */
export function runFailure(run: WorkflowRunRecord, stateDir: string, reusedSteps?: string[]): ExecutorFailure {
  const error = run.error;
  const code: WorkflowErrorCode =
    error && RUN_FAILURE_CODES.has(error.code)
      ? (error.code as WorkflowErrorCode)
      : run.status === "rejected"
        ? "WORKFLOW_REJECTED"
        : run.status === "budget_stopped"
          ? "WORKFLOW_BUDGET_EXCEEDED"
          : "WORKFLOW_STEP_FAILED";
  const suggestion =
    run.status === "rejected"
      ? `See what ran with: vibe workflow inspect ${run.id}`
      : `See which step stopped it with: vibe workflow inspect ${run.id}. Then continue it, keeping what succeeded: vibe run ${run.sourcePath ?? "<file>"} --resume --run-id ${run.id}`;
  return executorFailure(
    workflowError(code, error?.message ?? `Workflow run ${run.id} ended ${run.status}.`, suggestion, {
      ...(error?.data ?? {}),
      runId: run.id,
      status: run.status,
      ...(error?.stepId ? { step: error.stepId } : {}),
      stateDir,
      ...(reusedSteps ? { reusedSteps } : {}),
      ...(run.receipt ? { receipt: run.receipt } : {}),
    }),
  );
}

export function approvalNote(run: WorkflowRunRecord): string | undefined {
  if (run.status !== "waiting_approval") return undefined;
  const waiting = Object.entries(run.steps)
    .filter(([, state]) => state.status === "waiting_approval")
    .map(([id]) => id);
  return `Workflow run ${run.id} waits for approval of ${waiting.map((id) => `"${id}"`).join(", ")}. Approve with: vibe workflow approve ${run.id}, or reject with: vibe workflow reject ${run.id}`;
}

function outOfScope(run: WorkflowRunRecord | undefined, scope: WorkspaceScope): boolean {
  return !run || (scope.workspace !== undefined && !staysInside(run.cwd, scope.workspace));
}

function runNotFound(runId: string, stateDir: string): ExecutorFailure {
  return executorFailure(workflowError("WORKFLOW_RUN_NOT_FOUND", `No workflow run ${runId} in ${stateDir}.`, "List runs with: vibe workflow list", { runId }));
}

/**
 * Start a workflow run (or resume one) in the runtime, then wait until it
 * ends or waits for approval. The definition is validated here first, so
 * a refused file starts nothing even when no runtime is running. A run
 * that ends failed, budget_stopped or rejected is returned as a failure
 * whose `data` carries the run id, the step at fault and the receipt.
 */
export async function executeWorkflowRun(options: WorkflowRunOptions): Promise<WorkflowRunResult | ExecutorFailure> {
  const checked = await validated(options);
  if (!checked.ok) return checked.failure;
  const stateDir = checked.stateDir;
  if (options.resume && options.runId !== undefined && options.workspace !== undefined) {
    const known = readStore(stateDir, (store) => store.getWorkflowRun(options.runId!));
    if (outOfScope(known, options)) return runNotFound(options.runId, stateDir);
  }
  const params = {
    definition: checked.definition,
    inputs: options.inputs ?? {},
    cwd: resolve(options.cwd),
    via: options.via,
    ...(checked.sourcePath ? { sourcePath: checked.sourcePath } : {}),
    ...(options.resume && options.runId !== undefined ? { runId: options.runId } : {}),
  };
  const called = await callRuntime(stateDir, options.resume ? "workflow_resume" : "workflow_start", params);
  if (!called.ok) return executorFailure(called.failure);
  const answered = called.result as { run: WorkflowRunRecord; resumed?: boolean; reused?: string[] };
  const resumed = answered.resumed ?? false;
  const reusedSteps = resumed ? (answered.reused ?? []) : undefined;
  if (outOfScope(answered.run, options)) return runNotFound(answered.run.id, stateDir);

  let run = answered.run;
  let waitTimedOut = false;
  if (options.wait !== false) {
    ({ run, waitTimedOut } = await waitForWorkflowRun(stateDir, run, { pollMs: options.waitPollMs, timeoutMs: options.waitTimeoutMs }));
  }
  if (isRunEnded(run.status) && run.status !== "completed") return runFailure(run, stateDir, reusedSteps);
  const note = approvalNote(run);
  return {
    success: true,
    run,
    resumed,
    ...(reusedSteps ? { reusedSteps } : {}),
    stateDir,
    ...(run.receipt ? { receipt: run.receipt as unknown as WorkflowReceipt } : {}),
    ...(note ? { note } : {}),
    ...(waitTimedOut ? { waitTimedOut } : {}),
  };
}

// ── approval ───────────────────────────────────────────────────────────────

export interface WorkflowDecisionResult {
  success: true;
  run: WorkflowRunRecord;
  /** The steps approved or rejected. */
  steps: string[];
  stateDir: string;
}

/** Approve the steps of a run that wait for approval (one, with `step`). The runtime refuses any caller but the CLI. */
export async function executeWorkflowApprove(
  options: StateDirOption & WorkspaceScope & { runId: string; step?: string; via: JobVia },
): Promise<WorkflowDecisionResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  if (outOfScope(readStore(stateDir, (store) => store.getWorkflowRun(options.runId)), options)) return runNotFound(options.runId, stateDir);
  const called = await callRuntime(stateDir, "workflow_approve", { runId: options.runId, via: options.via, ...(options.step !== undefined ? { step: options.step } : {}) });
  if (!called.ok) return executorFailure(called.failure);
  const { run, steps } = called.result as { run: WorkflowRunRecord; steps: string[] };
  return { success: true, run, steps, stateDir };
}

/** Reject the steps of a run that wait for approval (one, with `step`): the run ends rejected without running what follows. */
export async function executeWorkflowReject(
  options: StateDirOption & WorkspaceScope & { runId: string; step?: string; via: JobVia; reason?: string },
): Promise<WorkflowDecisionResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  if (outOfScope(readStore(stateDir, (store) => store.getWorkflowRun(options.runId)), options)) return runNotFound(options.runId, stateDir);
  const called = await callRuntime(stateDir, "workflow_reject", {
    runId: options.runId,
    via: options.via,
    ...(options.step !== undefined ? { step: options.step } : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  });
  if (!called.ok) return executorFailure(called.failure);
  const { run, steps } = called.result as { run: WorkflowRunRecord; steps: string[] };
  return { success: true, run, steps, stateDir };
}

// ── reads ──────────────────────────────────────────────────────────────────

export interface WorkflowReadContext {
  stateDir: string;
  runtimeRunning: boolean;
  /** Set when a run here is open and no runtime is running. */
  note?: string;
}

async function readContext(stateDir: string, runs: WorkflowRunRecord[]): Promise<WorkflowReadContext> {
  const runtimeRunning = (await runtimeLiveness(stateDir, probeNonce)).running;
  const open = runs.filter((run) => !isRunEnded(run.status));
  if (runtimeRunning || open.length === 0) return { stateDir, runtimeRunning };
  const which = open.length === 1 ? `Workflow run ${open[0].id} is ${open[0].status}` : `${open.length} workflow runs are not finished`;
  return {
    stateDir,
    runtimeRunning,
    note: `${which}, and the runtime is not running, so nothing advances ${open.length === 1 ? "it" : "them"}. Start it with: ${runtimeStartHint(stateDir)}`,
  };
}

/** One step of a run as inspection shows it. */
export interface WorkflowStepView {
  id: string;
  operation: StepOperation;
  status: WorkflowStepStatus;
  dependsOn: string[];
  jobId?: string;
  jobState?: Job["state"];
  attempts?: number;
  error?: WorkflowRunError;
  approval?: WorkflowStepApproval;
  outputs: Array<{ path: string; sha256: string }>;
  /** Earlier jobs of the step that a resume replaced with `jobId`, oldest first; their spend is in the run's budget, not the receipt's totals. */
  supersededJobIds?: string[];
}

export interface WorkflowInspectResult extends WorkflowReadContext {
  success: true;
  run: WorkflowRunRecord;
  steps: WorkflowStepView[];
}

/** Where a run stands, step by step, read from the store with or without a runtime. */
export async function executeWorkflowInspect(options: StateDirOption & WorkspaceScope & { runId: string }): Promise<WorkflowInspectResult | ExecutorFailure> {
  const stateDir = resolveStateDir(options.stateDir);
  const found = readStore(stateDir, (store) => {
    const run = store.getWorkflowRun(options.runId);
    if (!run) return undefined;
    const workflow = run.definition as unknown as NormalizedWorkflow;
    const steps: WorkflowStepView[] = workflow.steps.map((step) => {
      const state = run.steps[step.id] ?? { status: "pending" as const };
      const job = state.jobId ? store.getJob(state.jobId) : undefined;
      return {
        id: step.id,
        operation: step.operation,
        status: state.status,
        dependsOn: [...step.dependsOn],
        ...(state.jobId ? { jobId: state.jobId } : {}),
        ...(job ? { jobState: job.state, attempts: job.attempts } : {}),
        ...(state.error ? { error: state.error } : {}),
        ...(state.approval ? { approval: state.approval } : {}),
        outputs: job ? job.artifacts.map((artifact) => ({ path: artifact.path, sha256: artifact.hash.value })) : [],
        ...(state.supersededJobIds?.length ? { supersededJobIds: [...state.supersededJobIds] } : {}),
      };
    });
    return { run, steps };
  });
  if (!found || outOfScope(found.run, options)) return runNotFound(options.runId, stateDir);
  return { success: true, run: found.run, steps: found.steps, ...(await readContext(stateDir, [found.run])) };
}

export interface WorkflowRunSummary {
  id: string;
  name: string;
  status: WorkflowRunStatus;
  cwd: string;
  sourcePath: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: WorkflowRunError;
}

export interface WorkflowListResult extends WorkflowReadContext {
  success: true;
  runs: WorkflowRunSummary[];
}

/** The workflow runs of the state directory, oldest first. */
export async function executeWorkflowList(options: StateDirOption & WorkspaceScope & { status?: string } = {}): Promise<WorkflowListResult | ExecutorFailure> {
  if (options.status !== undefined && !(WORKFLOW_RUN_STATUSES as readonly string[]).includes(options.status)) {
    return executorFailure(usageError(`Unknown workflow run status "${options.status}". Statuses: ${WORKFLOW_RUN_STATUSES.join(", ")}.`));
  }
  const stateDir = resolveStateDir(options.stateDir);
  const runs = readStore(stateDir, (store) => store.listWorkflowRuns()).filter((run) => !outOfScope(run, options));
  const shown = options.status ? runs.filter((run) => run.status === options.status) : runs;
  return {
    success: true,
    runs: shown.map((run) => ({
      id: run.id,
      name: run.name,
      status: run.status,
      cwd: run.cwd,
      sourcePath: run.sourcePath,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      ...(run.error ? { error: run.error } : {}),
    })),
    ...(await readContext(stateDir, runs)),
  };
}
