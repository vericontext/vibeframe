/**
 * @module manifest/job
 * @description Durable jobs as MCP tools: submit, inspect, list, cancel,
 *   retry, approve, reject, read the event log, and check the runtime. Each calls the same
 *   executor as its `vibe job` / `vibe runtime status` command. Results carry
 *   artifact references (path, sha256, bytes, MIME) and job metadata, never
 *   media bytes. There is no tool for `vibe runtime start`: the runtime is a
 *   long-lived process the user starts.
 *
 *   Unlike the CLI, the tools take no state directory: an agent always uses
 *   the one the user configured ($VIBEFRAME_RUNTIME_DIR or the default), so
 *   it cannot point the runtime client at a directory (and a lock) of its
 *   choosing. Every tool but submit sees only jobs submitted from the
 *   agent's workspace.
 */

import { z } from "zod";

import { defineTool, type AnyTool, type ToolExecuteResult } from "../define-tool.js";
import { executorFailure, failureFromError, type ExecutorFailure } from "../../commands/output.js";
import type { OutcomeContract } from "../../execution/outcome.js";
import type { Job } from "../../jobs/store.js";
import {
  executeJobCancel,
  executeJobEvents,
  executeJobInspect,
  executeJobList,
  executeJobReject,
  executeJobRetry,
  executeJobSubmit,
  executeRuntimeStatus,
} from "../../runtime/executors.js";
import { outcomeSchema, routingSchema } from "./operation.js";


export function failed(result: ExecutorFailure): ToolExecuteResult {
  return { success: false, error: result.failure.error, failure: result.failure };
}

/** Run an executor; an exception (an unreadable store) is a structured failure, not a crash. */
export async function settle<T>(label: string, fn: () => T | ExecutorFailure | Promise<T | ExecutorFailure>): Promise<T | ExecutorFailure> {
  try {
    return await fn();
  } catch (error) {
    return executorFailure(failureFromError(error, `${label} failed`, { fallback: "general" }));
  }
}

/** The fields a job listing needs; inspect returns the whole job. */
function compactJob(job: Job): Record<string, unknown> {
  return {
    id: job.id,
    operation: job.operation,
    state: job.state,
    attempts: job.attempts,
    provider: job.provider,
    model: job.model,
    externalId: job.external?.id ?? null,
    artifacts: job.artifacts,
    error: job.error,
    cancelError: job.cancelError,
    cost: job.cost,
    estimate: job.estimate ?? null,
    reservation: job.reservation ?? null,
    policy: job.policy ?? null,
    routing: job.routing ?? null,
    // A job under an outcome contract: each attempt's evidence and, once the loop stopped, why. Absent on any other job.
    ...(job.outcome !== undefined ? { outcome: job.outcome } : {}),
    takeId: job.takeId,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function jobLine(job: Job): string {
  const external = job.external ? ` (${job.external.provider} ${job.external.id})` : "";
  return `${job.id} ${job.operation} ${job.state}, attempt ${job.attempts}${external}`;
}

export const jobSubmitTool = defineTool({
  name: "job_submit",
  category: "job",
  cost: "high",
  title: "Submit Durable Job",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Submit one operation (as in operation_execute; parameters per capability_list) as a durable job to the local runtime, which runs it after this call returns and resumes or reconciles it after a restart. Async operations such as video.generate run only this way. Needs a running runtime (the user starts it with `vibe runtime start`); without one this fails with RUNTIME_NOT_RUNNING. Submitting charges nothing; a paid operation records its cost on the job when it runs, so confirm paid operations with the user first. The same idempotencyKey with the same request returns the existing job; with a different request it is refused. With no provider in params, routing chooses one (cheapest, or a preference order, within a placement and a maximum cost); the job records the decision as routing, and after a retryable provider failure it may move to the next eligible provider when the remaining budget covers its estimate and the approval policy allows it. A provider named in params is never replaced. With an outcome contract the runtime measures each attempt and may submit the same request again (never a rewritten one) for a failure another attempt may fix, within attempts.max, maxSpendUsd, the shared budget and the approval policy; the job's outcome lists each attempt's evidence and the stop reason, and a job whose output still misses the contract ends failed with OUTCOME_UNMET and a partial receipt. Follow the job with job_inspect or job_events.",
  schema: z.object({
    operation: z.string().describe("Operation id, e.g. image.generate or video.generate."),
    params: z.record(z.unknown()).optional().describe("Operation parameters as a JSON object; see capability_list."),
    idempotencyKey: z.string().optional().describe("Same key and request returns the existing job instead of submitting again."),
    wait: z.boolean().optional().describe("Wait until the job is finished or its outcome is unknown before returning."),
    routing: routingSchema.optional(),
    outcome: outcomeSchema.optional(),
  }),
  async execute(args, ctx) {
    const result = await settle("job_submit", () =>
      executeJobSubmit({
        operation: args.operation,
        params: args.params ?? {},
        cwd: ctx.workingDirectory,
        via: "mcp",
        ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
        ...(args.routing !== undefined ? { routing: args.routing } : {}),
        ...(args.outcome !== undefined ? { outcome: args.outcome as OutcomeContract } : {}),
        ...(args.wait ? { wait: true } : {}),
      }),
    );
    if (!result.success) return failed(result);
    const { job, replay, stateDir: dir, waitTimedOut } = result;
    return {
      success: true,
      data: { job: compactJob(job), replay, stateDir: dir, costUsd: 0, ...(waitTimedOut ? { waitTimedOut } : {}) },
      humanLines: [`${replay ? "existing " : ""}${jobLine(job)}`],
    };
  },
});

export const jobInspectTool = defineTool({
  name: "job_inspect",
  category: "job",
  cost: "free",
  title: "Inspect Durable Job",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Show one durable job: state, state history, attempts, provider external id, output artifacts (path, sha256, bytes, MIME), error, recorded cancel error, cost, and receipt. Reads the job store directly, so it answers with or without a runtime; a note says when the job is unfinished and no runtime is running to advance it.",
  schema: z.object({
    id: z.string().describe("Job id, e.g. job_abc123."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_inspect", () => executeJobInspect({ id: args.id, workspace: ctx.workingDirectory }));
    if (!result.success) return failed(result);
    const { job, stateDir: dir, runtimeRunning, note } = result;
    return {
      success: true,
      data: { job: job as unknown as Record<string, unknown>, stateDir: dir, runtimeRunning, ...(note ? { note } : {}) },
      humanLines: [jobLine(job), ...(note ? [note] : [])],
    };
  },
});

export const jobListTool = defineTool({
  name: "job_list",
  category: "job",
  cost: "free",
  title: "List Durable Jobs",
  annotations: { readOnly: true, openWorld: false },
  description:
    "List durable jobs (oldest first) with their state, attempts, external id, artifacts, error, cost, estimate, budget reservation, and policy decision, plus counts per state; optionally only jobs in one state (waiting_approval, queued, running, submitting, waiting_external, cancel_requested, collecting, unknown_external_state, completed, failed, cancelled). Works with or without a runtime.",
  schema: z.object({
    state: z.string().optional().describe("Only jobs in this state, e.g. waiting_external."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_list", () =>
      executeJobList({ workspace: ctx.workingDirectory, ...(args.state !== undefined ? { state: args.state } : {}) }),
    );
    if (!result.success) return failed(result);
    const { jobs, counts, stateDir: dir, runtimeRunning, note } = result;
    return {
      success: true,
      data: { jobs: jobs.map(compactJob), counts, stateDir: dir, runtimeRunning, ...(note ? { note } : {}) },
      humanLines: jobs.length > 0 ? jobs.map(jobLine) : ["no jobs"],
    };
  },
});

export const jobCancelTool = defineTool({
  name: "job_cancel",
  category: "job",
  cost: "free",
  title: "Cancel Durable Job",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Cancel a durable job through the running runtime. A queued job is cancelled at once; a job waiting on a provider that can cancel is cancelled through the provider. With a provider that has no cancel API or refuses, the job keeps its truthful state and records the cancel error (see job_inspect). A finished job is refused.",
  schema: z.object({
    id: z.string().describe("Job id."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_cancel", () => executeJobCancel({ id: args.id, workspace: ctx.workingDirectory }));
    if (!result.success) return failed(result);
    return { success: true, data: { job: compactJob(result.job), stateDir: result.stateDir }, humanLines: [jobLine(result.job)] };
  },
});

export const jobRetryTool = defineTool({
  name: "job_retry",
  category: "job",
  cost: "high",
  title: "Retry Durable Job",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Queue a failed or cancelled durable job for another attempt through the running runtime. Retrying a paid operation submits it to the provider again and is billed again (only a job that failed after the provider finished collects the same result without a new submit), so confirm with the user first, as for job_submit. A job in unknown_external_state (the provider may have accepted and billed the first submit) is refused unless acknowledgeUnknown is true; ask the user before acknowledging. Only jobs submitted from this workspace can be retried.",
  schema: z.object({
    id: z.string().describe("Job id."),
    acknowledgeUnknown: z.boolean().optional().describe("Retry a job whose submit outcome is unknown, accepting a possible second charge."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_retry", () =>
      executeJobRetry({ id: args.id, workspace: ctx.workingDirectory, acknowledgeUnknown: args.acknowledgeUnknown === true }),
    );
    if (!result.success) return failed(result);
    return { success: true, data: { job: compactJob(result.job), stateDir: result.stateDir }, humanLines: [jobLine(result.job)] };
  },
});

export const jobRejectTool = defineTool({
  name: "job_reject",
  category: "job",
  cost: "free",
  title: "Reject Durable Job",
  annotations: { readOnly: false, destructive: false, openWorld: false },
  description:
    "Reject a durable job waiting in waiting_approval (there is no MCP approve: only the user approves, with `vibe job approve <id>` at the CLI, so ask them to run it when a job should go ahead): it ends cancelled with a JOB_REJECTED error carrying the reason, nothing is sent to the provider, and its budget reservation is released. A job that is not waiting for approval is refused with JOB_NOT_WAITING_APPROVAL. Only jobs submitted from this workspace can be rejected.",
  schema: z.object({
    id: z.string().describe("Job id."),
    reason: z.string().optional().describe("Why the job is rejected; recorded in the job's error."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_reject", () =>
      executeJobReject({ id: args.id, via: "mcp", workspace: ctx.workingDirectory, ...(args.reason !== undefined ? { reason: args.reason } : {}) }),
    );
    if (!result.success) return failed(result);
    return { success: true, data: { job: compactJob(result.job), stateDir: result.stateDir }, humanLines: [jobLine(result.job)] };
  },
});

export const jobEventsTool = defineTool({
  name: "job_events",
  category: "job",
  cost: "free",
  title: "Read Job Events",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Return a durable job's event log in order, each event with a strictly increasing sequence number, its time, type, and the job's state after it. Pass after to read only events newer than a sequence number you already have. Works with or without a runtime.",
  schema: z.object({
    id: z.string().describe("Job id."),
    after: z.number().int().nonnegative().optional().describe("Only events with a sequence number greater than this."),
  }),
  async execute(args, ctx) {
    const result = await settle("job_events", () =>
      executeJobEvents({ id: args.id, workspace: ctx.workingDirectory, ...(args.after !== undefined ? { after: args.after } : {}) }),
    );
    if (!result.success) return failed(result);
    const { jobId, state, events, stateDir: dir, runtimeRunning, note } = result;
    return {
      success: true,
      data: { jobId, state, events, stateDir: dir, runtimeRunning, ...(note ? { note } : {}) },
      humanLines: events.map((event) => `${event.seq} ${event.type}${event.state ? ` ${event.state}` : ""}`),
    };
  },
});

export const runtimeStatusTool = defineTool({
  name: "runtime_status",
  category: "runtime",
  cost: "free",
  title: "Runtime Status",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Report whether a local runtime is running on the state directory (pid and port when it is), the job counts per state, the command that starts one when none is running, and `capabilities`: what the machine can run locally (FFmpeg and ffprobe, CPU count, memory, free disk, configured local endpoints by origin with reachability, and the local concurrency limit; more local jobs than the limit wait queued). The runtime itself is started by the user with `vibe runtime start`; there is no tool for that.",
  schema: z.object({}),
  async execute() {
    const result = await settle("runtime_status", () => executeRuntimeStatus());
    if (!result.success) return failed(result);
    const data: Record<string, unknown> = { ...result };
    delete data.success;
    return {
      success: true,
      data,
      humanLines: [result.running ? `runtime running, pid ${String(result.pid)}` : `no runtime running on ${result.stateDir}`],
    };
  },
});

export const jobTools: readonly AnyTool[] = [
  jobSubmitTool as unknown as AnyTool,
  jobInspectTool as unknown as AnyTool,
  jobListTool as unknown as AnyTool,
  jobCancelTool as unknown as AnyTool,
  jobRetryTool as unknown as AnyTool,
  jobRejectTool as unknown as AnyTool,
  jobEventsTool as unknown as AnyTool,
  runtimeStatusTool as unknown as AnyTool,
];
