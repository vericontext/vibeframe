/**
 * `vibe job`: durable jobs on the local runtime.
 *
 * `submit` hands an execution request to the running runtime (`vibe runtime
 * start`), which runs it whether or not this process is still there.
 * `cancel` and `retry` also go to the runtime, the only writer. `inspect`,
 * `list`, and `events` read the job store directly, so they answer with or
 * without a runtime and say so when a job is not finished and nothing will
 * advance it.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { parseParams } from "./_shared/parse-params.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess, type ExecutorFailure } from "./output.js";
import type { Job, JobEvent } from "../jobs/store.js";
import {
  executeJobCancel,
  executeJobEvents,
  executeJobInspect,
  executeJobList,
  executeJobRetry,
  executeJobSubmit,
} from "../runtime/executors.js";

const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";

/** Run an executor; a thrown error (an unreadable store) exits with the structured error too. */
async function run<T extends { success: true }>(label: string, fn: () => Promise<T | ExecutorFailure>): Promise<T> {
  let result: T | ExecutorFailure;
  try {
    result = await fn();
  } catch (error) {
    exitWithError(failureFromError(error, `${label} failed`, { fallback: "general" }));
  }
  if (!result.success) exitWithError(result.failure);
  return result;
}

function colorState(state: string): string {
  if (state === "completed") return chalk.green(state);
  if (state === "failed" || state === "unknown_external_state") return chalk.red(state);
  if (state === "cancelled") return chalk.yellow(state);
  return chalk.cyan(state);
}

/** One job: state, attempts, external id, artifacts, error, cost, and receipt summary. */
function printJob(job: Job): void {
  const by = job.provider ? ` via ${job.provider}${job.model ? `/${job.model}` : ""}` : "";
  console.log(`${chalk.bold(job.id)}  ${job.operation}${by}  ${colorState(job.state)}  attempt ${job.attempts}`);
  if (job.external) console.log(`  external ${job.external.provider} ${job.external.id}`);
  for (const artifact of job.artifacts) {
    console.log(`  artifact ${artifact.path}  ${artifact.mimeType}  ${artifact.bytes} bytes  sha256 ${artifact.hash.value}`);
  }
  if (job.error) console.log(chalk.red(`  error ${job.error.code}: ${job.error.message}`));
  if (job.cancelError) console.log(chalk.yellow(`  cancel error ${job.cancelError.code}: ${job.cancelError.message}`));
  if (job.cost) console.log(`  cost $${job.cost.usd} (${job.cost.basis})${job.takeId ? `  take ${job.takeId}` : ""}`);
  if (job.receipt) {
    const receipt = job.receipt;
    console.log(`  receipt ${receipt.executionId} ${receipt.status}, validation ${receipt.validation.technical.status}, ${receipt.timing.durationMs} ms`);
  }
}

function printNote(note: string | undefined): void {
  if (note) console.log(chalk.yellow(`\n${note}`));
}

export const jobCommand = new Command("job")
  .description("Submit, follow, cancel, and retry durable jobs on the local runtime")
  .addHelpText("after", `
A durable job runs one execution request (an operation and its --params, as
in vibe operation execute) on the local runtime, which keeps it going after
the submitting process exits and resumes or reconciles it after a restart.
Start the runtime first: vibe runtime start. Reads (inspect, list, events)
work without it. Submitting charges nothing; a paid operation records its
cost on the job and its take when it runs.

Examples:
  $ vibe job submit image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe job inspect job_abc123 --json
  $ vibe job list --state waiting_external --json
  $ vibe job events job_abc123 --after 4 --json
  $ vibe job cancel job_abc123
  $ vibe job retry job_abc123 --acknowledge-unknown
`);

jobCommand
  .command("submit")
  .description("Submit an operation as a durable job to the running runtime")
  .argument("<operation>", "Operation id, e.g. image.generate or video.generate")
  .option("--params <json>", "Operation parameters as a JSON object")
  .option("--idempotency-key <key>", "Same key and request returns the existing job; same key with a different request is refused")
  .option("--wait", "Wait until the job is finished (or its outcome is unknown) and print its final state")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (operation: string, options: { params?: unknown; idempotencyKey?: string; wait?: boolean; stateDir?: string }) => {
    const startedAt = Date.now();
    const params = parseParams(options.params);
    const result = await run("job submit", () =>
      executeJobSubmit({
        operation,
        params,
        cwd: process.cwd(),
        via: "cli",
        ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.wait ? { wait: true } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    const { job, replay, stateDir, waitTimedOut } = result;
    if (isJsonMode()) {
      // Submitting charges nothing: the runtime runs the job and records its cost on the job.
      outputSuccess({
        command: "job submit",
        startedAt,
        costUsd: 0,
        data: { job, replay, stateDir, ...(waitTimedOut ? { waitTimedOut } : {}) },
      });
      return;
    }
    if (replay) console.log(chalk.dim("The idempotency key already names this job; nothing new was submitted."));
    printJob(job);
    if (!options.wait) console.log(chalk.dim(`  Follow it with: vibe job inspect ${job.id}${options.stateDir ? ` --state-dir ${stateDir}` : ""}`));
  });

jobCommand
  .command("inspect")
  .description("Show one job: state, history, external id, artifacts, error, cost, and receipt")
  .argument("<id>", "Job id")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job inspect", () => executeJobInspect({ id, ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}) }));
    if (isJsonMode()) {
      const { job, stateDir, runtimeRunning, note } = result;
      outputSuccess({ command: "job inspect", startedAt, costUsd: 0, data: { job, stateDir, runtimeRunning, ...(note ? { note } : {}) } });
      return;
    }
    printJob(result.job);
    for (const entry of result.job.history) {
      console.log(chalk.dim(`  ${entry.at}  ${entry.from ?? "-"} -> ${entry.to}${entry.reason ? `  (${entry.reason})` : ""}`));
    }
    printNote(result.note);
  });

jobCommand
  .command("list")
  .description("List durable jobs, optionally only those in one state")
  .option("--state <state>", "Only jobs in this state, e.g. queued, waiting_external, completed")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (options: { state?: string; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job list", () =>
      executeJobList({
        ...(options.state !== undefined ? { state: options.state } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    if (isJsonMode()) {
      const { jobs, counts, stateDir, runtimeRunning, note } = result;
      outputSuccess({ command: "job list", startedAt, costUsd: 0, data: { jobs, counts, stateDir, runtimeRunning, ...(note ? { note } : {}) } });
      return;
    }
    if (result.jobs.length === 0) console.log(chalk.dim(`No jobs${options.state ? ` in state ${options.state}` : ""} in ${result.stateDir}.`));
    for (const job of result.jobs) {
      const external = job.external ? `  ${job.external.provider} ${job.external.id}` : "";
      console.log(`${job.id}  ${job.operation}  ${colorState(job.state)}  attempt ${job.attempts}${external}  ${chalk.dim(job.createdAt)}`);
    }
    printNote(result.note);
  });

jobCommand
  .command("cancel")
  .description("Cancel a job; with a provider that cannot cancel, the job keeps its state and records why")
  .argument("<id>", "Job id")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job cancel", () => executeJobCancel({ id, ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}) }));
    if (isJsonMode()) {
      outputSuccess({ command: "job cancel", startedAt, costUsd: 0, data: { job: result.job, stateDir: result.stateDir } });
      return;
    }
    printJob(result.job);
  });

jobCommand
  .command("retry")
  .description("Run a failed or cancelled job again (a paid job submitted again is billed again); a job in unknown_external_state needs --acknowledge-unknown")
  .argument("<id>", "Job id")
  .option("--acknowledge-unknown", "Retry a job whose submit outcome is unknown, accepting that the provider may already have accepted and billed it")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { acknowledgeUnknown?: boolean; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job retry", () =>
      executeJobRetry({
        id,
        acknowledgeUnknown: options.acknowledgeUnknown === true,
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    if (isJsonMode()) {
      // Retrying only queues the job; the runtime records what the new attempt costs.
      outputSuccess({ command: "job retry", startedAt, costUsd: 0, data: { job: result.job, stateDir: result.stateDir } });
      return;
    }
    printJob(result.job);
  });

jobCommand
  .command("events")
  .description("Print a job's event log in sequence order, optionally only events after a sequence number")
  .argument("<id>", "Job id")
  .option("--after <seq>", "Only events with a sequence number greater than this")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { after?: string | number; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job events", () =>
      executeJobEvents({
        id,
        ...(options.after !== undefined ? { after: Number(options.after) } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    if (isJsonMode()) {
      const { jobId, state, events, stateDir, runtimeRunning, note } = result;
      outputSuccess({ command: "job events", startedAt, costUsd: 0, data: { jobId, state, events, stateDir, runtimeRunning, ...(note ? { note } : {}) } });
      return;
    }
    if (result.events.length === 0) console.log(chalk.dim(`No events for ${result.jobId}${options.after !== undefined ? ` after ${String(options.after)}` : ""}.`));
    for (const event of result.events) console.log(formatEvent(event));
    printNote(result.note);
  });

function formatEvent(event: JobEvent): string {
  const state = event.state ? `  ${colorState(event.state)}` : "";
  return `${String(event.seq).padStart(5)}  ${chalk.dim(event.at)}  ${event.type}${state}`;
}

applyTiers(jobCommand, { submit: "high", inspect: "free", list: "free", cancel: "free", retry: "high", events: "free" });
