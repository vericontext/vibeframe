/**
 * @module manifest/workflow
 * @description Declarative media workflows as MCP tools: validate, estimate,
 *   inspect and run. Each calls the same executor as its `vibe workflow` /
 *   `vibe run` command, with `via: "mcp"`, relative paths resolved against
 *   the agent's workspace and every read scoped to it (a workflow file
 *   outside it is refused; a run started from elsewhere is not found).
 *
 *   Like the job tools, they take no state directory: an agent always uses
 *   the one the user configured. There is deliberately no tool that approves
 *   a workflow step: only the user approves, with
 *   `vibe workflow approve <runId>` at the CLI.
 */

import { z } from "zod";

import { defineTool, type AnyTool } from "../define-tool.js";
import { executorFailure, usageError } from "../../commands/output.js";
import type { WorkflowRunRecord } from "../../jobs/workflow-runs.js";
import {
  executeWorkflowEstimate,
  executeWorkflowInspect,
  executeWorkflowRun,
  executeWorkflowValidate,
} from "../../workflow/index.js";
import { failed, settle } from "./job.js";

const sourceSchema = {
  file: z.string().optional().describe("Workflow YAML file, relative to the workspace. Give file or definition."),
  definition: z.record(z.unknown()).optional().describe("The workflow definition as a JSON object (version, name, inputs, budget, steps), instead of a file."),
  inputs: z.record(z.unknown()).optional().describe("Workflow input values by name; text is coerced to each input's declared type."),
};

function source(args: { file?: string; definition?: Record<string, unknown>; inputs?: Record<string, unknown> }, workingDirectory: string) {
  return {
    ...(args.file !== undefined ? { file: args.file } : {}),
    ...(args.definition !== undefined ? { definition: args.definition } : {}),
    inputs: args.inputs ?? {},
    cwd: workingDirectory,
    via: "mcp" as const,
    workspace: workingDirectory,
  };
}

function runLine(run: WorkflowRunRecord): string {
  const steps = Object.entries(run.steps).map(([id, state]) => `${id} ${state.status}`);
  return `${run.id} ${run.name} ${run.status}: ${steps.join(", ")}`;
}

export const workflowValidateTool = defineTool({
  name: "workflow_validate",
  category: "workflow",
  cost: "free",
  title: "Validate Workflow",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Check a declarative media workflow (version: 1, steps that name a contract operation from capability_list, or approval) and its inputs before anything runs: the schema, step ids, operations and parameters, ${{ inputs.<name> }} and ${{ steps.<id>.output }} references, dependency cycles, artifact media types and that every file stays inside the workspace or the runtime's artifact store; then the steps that depend on no other step are checked as their jobs would be (the policy, input files, an output that already exists, a video provider's key). A refusal is a structured error naming the step (and parameter or reference) at fault, with a stable WORKFLOW_* code, or, for a first step's own check, the code its job would fail with (for example NOT_FOUND or API_KEY_MISSING). Makes no provider request, starts no job and writes no file. Returns the checked workflow, the resolved inputs and the plan (dependencies and run groups).",
  schema: z.object(sourceSchema),
  async execute(args, ctx) {
    const result = await settle("workflow_validate", () => executeWorkflowValidate(source(args, ctx.workingDirectory)));
    if (!result.success) return failed(result);
    const { name, version, sourcePath, workflow, inputs, plan } = result;
    return {
      success: true,
      data: { valid: true, name, version, sourcePath, workflow, inputs, plan, costUsd: 0 },
      humanLines: [`${name}: valid, ${workflow.steps.length} steps in ${plan.groups.length} groups`],
    };
  },
});

export const workflowEstimateTool = defineTool({
  name: "workflow_estimate",
  category: "workflow",
  cost: "free",
  title: "Estimate Workflow Cost",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Estimate a declarative media workflow before it runs: for each step its operation, provider and model where known, and its catalog cost estimate (the same figure operation_estimate gives that request) or unknown; the total as a decimal-string USD amount (a lower bound when a step is unknown); and the comparison with the workflow's budget. Validates the workflow first, with the same definition refusals as workflow_validate (but not its first-step checks, so it needs no provider key). Makes no provider request, starts no job and writes no file. Use it before workflow_run and confirm paid steps with the user.",
  schema: z.object(sourceSchema),
  async execute(args, ctx) {
    const result = await settle("workflow_estimate", () => executeWorkflowEstimate(source(args, ctx.workingDirectory)));
    if (!result.success) return failed(result);
    const { sourcePath, plan, estimate } = result;
    return {
      success: true,
      data: { sourcePath, plan, estimate, costUsd: 0 },
      humanLines: [
        ...estimate.steps.map((step) => `${step.id} ${step.operation}: ${step.estimate.status === "estimated" ? `$${step.estimate.usd ?? "?"}` : "unknown"}`),
        `total $${estimate.totalUsd}${estimate.lowerBound ? " (lower bound)" : ""}${estimate.budget ? `, budget $${estimate.budget.usd}${estimate.budget.exceeded ? " exceeded" : ""}` : ""}`,
      ],
    };
  },
});

export const workflowInspectTool = defineTool({
  name: "workflow_inspect",
  category: "workflow",
  cost: "free",
  title: "Inspect Workflow Run",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Show one workflow run step by step: each step's status (completed, failed, skipped, waiting_approval, not_run, unknown, ...), its durable job and job state, its dependencies, its output files with sha256, its error code and message, and the run's workflow receipt once it has ended. Reads the job store directly, so it answers with or without a runtime; a note says when the run is unfinished and no runtime is running. Only runs started from this workspace are visible. A run waiting for approval continues only when the user runs `vibe workflow approve <runId>` at the CLI; there is no MCP approve.",
  schema: z.object({
    runId: z.string().describe("Workflow run id, e.g. wf_abc123."),
  }),
  async execute(args, ctx) {
    const result = await settle("workflow_inspect", () => executeWorkflowInspect({ runId: args.runId, workspace: ctx.workingDirectory }));
    if (!result.success) return failed(result);
    const { run, steps, stateDir, runtimeRunning, note } = result;
    return {
      success: true,
      data: { run: run as unknown as Record<string, unknown>, steps, stateDir, runtimeRunning, ...(note ? { note } : {}), costUsd: 0 },
      humanLines: [runLine(run), ...(note ? [note] : [])],
    };
  },
});

export const workflowRunTool = defineTool({
  name: "workflow_run",
  category: "workflow",
  cost: "very-high",
  title: "Run Workflow",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Start a declarative media workflow on the local runtime (or resume one with resume: true, optionally a given runId), which runs each operation step as a durable job after this call returns. Needs a running runtime (the user starts it with `vibe runtime start`); without one this fails with RUNTIME_NOT_RUNNING. The workflow is validated first, so a refused file starts nothing. Paid steps are billed when they run and the workflow's budget stops the run before a step that would cross it, so run workflow_estimate first and confirm paid steps with the user. Resume reruns only failed steps and those after them; completed steps are reused, never resubmitted. With wait: true the call returns when the run ends or waits for approval; a run that ends failed, budget_stopped or rejected is a structured error carrying the run id and the workflow receipt. A run waiting for approval continues only when the user runs `vibe workflow approve <runId>` at the CLI. Follow a run with workflow_inspect.",
  schema: z.object({
    ...sourceSchema,
    resume: z.boolean().optional().describe("Continue the newest run of this workflow in the workspace (or runId) instead of starting one."),
    runId: z.string().optional().describe("With resume: the run to continue."),
    wait: z.boolean().optional().describe("Wait until the run ends or waits for approval before returning (default false)."),
  }),
  async execute(args, ctx) {
    if (args.runId !== undefined && !args.resume) {
      return failed(executorFailure(usageError("runId picks the run resume continues; pass resume: true with it.")));
    }
    const result = await settle("workflow_run", () =>
      executeWorkflowRun({
        ...source(args, ctx.workingDirectory),
        wait: args.wait === true,
        ...(args.resume ? { resume: true } : {}),
        ...(args.runId !== undefined ? { runId: args.runId } : {}),
      }),
    );
    if (!result.success) return failed(result);
    const { run, resumed, reusedSteps, stateDir, receipt, note } = result;
    return {
      success: true,
      data: {
        runId: run.id,
        status: run.status,
        resumed,
        ...(reusedSteps ? { reusedSteps } : {}),
        stateDir,
        steps: run.steps,
        ...(receipt ? { receipt } : {}),
        ...(note ? { note } : {}),
      },
      humanLines: [runLine(run), ...(note ? [note] : [])],
    };
  },
});

export const workflowTools: readonly AnyTool[] = [
  workflowValidateTool as unknown as AnyTool,
  workflowEstimateTool as unknown as AnyTool,
  workflowInspectTool as unknown as AnyTool,
  workflowRunTool as unknown as AnyTool,
];
