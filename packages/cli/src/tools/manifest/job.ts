/**
 * @module manifest/job
 * @description Durable jobs as MCP tools: submit, inspect, list, cancel,
 *   retry, read the event log, and check the runtime. Each calls the same
 *   executor as its `vibe job` / `vibe runtime status` command. Results carry
 *   artifact references (path, sha256, bytes, MIME) and job metadata, never
 *   media bytes. There is no tool for `vibe runtime start`: the runtime is a
 *   long-lived process the user starts.
 */

import { z } from "zod";

import { defineTool, type AnyTool, type ToolExecuteResult } from "../define-tool.js";
import { executorFailure, failureFromError, type ExecutorFailure } from "../../commands/output.js";
import type { Job } from "../../jobs/store.js";
import {
  executeJobCancel,
  executeJobEvents,
  executeJobInspect,
  executeJobList,
  executeJobRetry,
  executeJobSubmit,
  executeRuntimeStatus,
} from "../../runtime/executors.js";

const stateDir = z
  .string()
  .optional()
  .describe("Runtime state directory. Default: $VIBEFRAME_RUNTIME_DIR, else ~/.vibeframe/runtime.");

function failed(result: ExecutorFailure): ToolExecuteResult {
  return { success: false, error: result.failure.error, failure: result.failure };
}

/** Run an executor; an exception (an unreadable store) is a structured failure, not a crash. */
async function settle<T>(label: string, fn: () => Promise<T | ExecutorFailure>): Promise<T | ExecutorFailure> {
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
    "Submit one operation (as in operation_execute; parameters per capability_list) as a durable job to the local runtime, which runs it after this call returns and resumes or reconciles it after a restart. Async operations such as video.generate run only this way. Needs a running runtime (the user starts it with `vibe runtime start`); without one this fails with RUNTIME_NOT_RUNNING. Submitting charges nothing; a paid operation records its cost on the job when it runs, so confirm paid operations with the user first. The same idempotencyKey with the same request returns the existing job; with a different request it is refused. Follow the job with job_inspect or job_events.",
  schema: z.object({
    operation: z.string().describe("Operation id, e.g. image.generate or video.generate."),
    params: z.record(z.unknown()).optional().describe("Operation parameters as a JSON object; see capability_list."),
    idempotencyKey: z.string().optional().describe("Same key and request returns the existing job instead of submitting again."),
    wait: z.boolean().optional().describe("Wait until the job is finished or its outcome is unknown before returning."),
    stateDir,
  }),
  async execute(args, ctx) {
    const result = await settle("job_submit", () =>
      executeJobSubmit({
        operation: args.operation,
        params: args.params ?? {},
        cwd: ctx.workingDirectory,
        via: "mcp",
        ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
        ...(args.wait ? { wait: true } : {}),
        ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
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
    stateDir,
  }),
  async execute(args) {
    const result = await settle("job_inspect", () => executeJobInspect({ id: args.id, ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}) }));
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
    "List durable jobs (oldest first) with their state, attempts, external id, artifacts, error, and cost, plus counts per state; optionally only jobs in one state (queued, running, submitting, waiting_external, cancel_requested, collecting, unknown_external_state, completed, failed, cancelled). Works with or without a runtime.",
  schema: z.object({
    state: z.string().optional().describe("Only jobs in this state, e.g. waiting_external."),
    stateDir,
  }),
  async execute(args) {
    const result = await settle("job_list", () =>
      executeJobList({
        ...(args.state !== undefined ? { state: args.state } : {}),
        ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
      }),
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
    stateDir,
  }),
  async execute(args) {
    const result = await settle("job_cancel", () => executeJobCancel({ id: args.id, ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}) }));
    if (!result.success) return failed(result);
    return { success: true, data: { job: compactJob(result.job), stateDir: result.stateDir }, humanLines: [jobLine(result.job)] };
  },
});

export const jobRetryTool = defineTool({
  name: "job_retry",
  category: "job",
  cost: "free",
  title: "Retry Durable Job",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Queue a failed durable job for another attempt through the running runtime. A job in unknown_external_state (the provider may have accepted and billed the first submit) is refused unless acknowledgeUnknown is true; ask the user before acknowledging, because a retry may be billed again.",
  schema: z.object({
    id: z.string().describe("Job id."),
    acknowledgeUnknown: z.boolean().optional().describe("Retry a job whose submit outcome is unknown, accepting a possible second charge."),
    stateDir,
  }),
  async execute(args) {
    const result = await settle("job_retry", () =>
      executeJobRetry({
        id: args.id,
        acknowledgeUnknown: args.acknowledgeUnknown === true,
        ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
      }),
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
    stateDir,
  }),
  async execute(args) {
    const result = await settle("job_events", () =>
      executeJobEvents({
        id: args.id,
        ...(args.after !== undefined ? { after: args.after } : {}),
        ...(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}),
      }),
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
    "Report whether a local runtime is running on the state directory (pid and port when it is), the job counts per state, and the command that starts one when none is running. The runtime itself is started by the user with `vibe runtime start`; there is no tool for that.",
  schema: z.object({ stateDir }),
  async execute(args) {
    const result = await settle("runtime_status", () => executeRuntimeStatus(args.stateDir !== undefined ? { stateDir: args.stateDir } : {}));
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
  jobEventsTool as unknown as AnyTool,
  runtimeStatusTool as unknown as AnyTool,
];
