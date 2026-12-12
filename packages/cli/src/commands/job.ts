/**
 * `vibe job`: durable jobs on the local runtime.
 *
 * `submit` hands an execution request to the running runtime (`vibe runtime
 * start`), which runs it whether or not this process is still there.
 * `cancel`, `retry`, `approve`, and `reject` also go to the runtime, the
 * only writer. `inspect`, `list`, and `events` read the job store directly,
 * so they answer with or without a runtime and say so when a job is not
 * finished and nothing will advance it.
 *
 * With `--runtime-url` (or `$VIBEFRAME_RUNTIME_URL`), `submit`, `inspect`,
 * `list`, `events`, `cancel`, and `retry` talk to a runtime over its HTTP
 * API instead, with `--runtime-token`, and touch no local state directory.
 * `$VIBEFRAME_RUNTIME_TOKEN` is sent only to `$VIBEFRAME_RUNTIME_URL`: a URL
 * from `--runtime-url` gets a token only from `--runtime-token`, so a token
 * set for one runtime never reaches a host a flag names. `approve` and
 * `reject` stay local.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { parseParams } from "./_shared/parse-params.js";
import { exitWithError, failureFromError, isJsonMode, outputSuccess, usageError, type ExecutorFailure } from "./output.js";
import type { RuntimeTarget } from "../api/client.js";
import type { Job, JobEvent } from "../jobs/store.js";
import {
  executeJobApprove,
  executeJobCancel,
  executeJobEvents,
  executeJobInspect,
  executeJobList,
  executeJobReject,
  executeJobRetry,
  executeJobSubmit,
} from "../runtime/executors.js";

const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";
const RUNTIME_URL_HELP =
  "Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir";
const RUNTIME_URL_SUBMIT_HELP = `${RUNTIME_URL_HELP}. A relative output in --params then resolves in the runtime's job workspace, not this directory`;
const RUNTIME_TOKEN_HELP =
  "The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url";

interface RuntimeUrlOptions {
  runtimeUrl?: string;
  runtimeToken?: string;
  stateDir?: string;
}

/**
 * The runtime to reach by URL, or undefined for the state directory. A flag
 * wins over its environment variable; an explicit --state-dir also wins
 * over $VIBEFRAME_RUNTIME_URL, but --runtime-url with --state-dir is a
 * usage error, since they name two runtimes. $VIBEFRAME_RUNTIME_TOKEN is
 * used only with $VIBEFRAME_RUNTIME_URL.
 */
function runtimeTarget(options: RuntimeUrlOptions): { runtime?: RuntimeTarget } {
  if (options.runtimeUrl !== undefined && options.stateDir !== undefined) {
    exitWithError(usageError("--runtime-url and --state-dir name two different runtimes; give one of them.", "Use --runtime-url for a runtime reached over HTTP, or --state-dir for one on this machine."));
  }
  if (options.runtimeUrl !== undefined) {
    return { runtime: { url: options.runtimeUrl, ...(options.runtimeToken !== undefined ? { token: options.runtimeToken } : {}) } };
  }
  const url = options.stateDir === undefined ? process.env.VIBEFRAME_RUNTIME_URL || undefined : undefined;
  if (url === undefined) return {};
  // The environment's token belongs to the environment's URL only.
  const token = options.runtimeToken ?? (process.env.VIBEFRAME_RUNTIME_TOKEN || undefined);
  return { runtime: { url, ...(token !== undefined ? { token } : {}) } };
}

/** The local state directory, or the runtime URL, for an executor call. */
function targetOptions(options: RuntimeUrlOptions): { stateDir?: string; runtime?: RuntimeTarget } {
  const target = runtimeTarget(options);
  if (target.runtime) return target;
  return options.stateDir !== undefined ? { stateDir: options.stateDir } : {};
}

/** The flag that names the same runtime again, for a follow-up hint. */
function targetHint(options: RuntimeUrlOptions, result: { stateDir: string; runtimeUrl?: string }): string {
  if (result.runtimeUrl !== undefined) return options.runtimeUrl !== undefined ? ` --runtime-url ${result.runtimeUrl}` : "";
  return options.stateDir ? ` --state-dir ${result.stateDir}` : "";
}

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
  if (state === "waiting_approval") return chalk.magenta(state);
  return chalk.cyan(state);
}

/** The job's estimate, budget reservation, and policy decision on one line; empty for a job written before budgets. */
function accountingLine(job: Job): string {
  const parts: string[] = [];
  if (job.estimate) parts.push(job.estimate.status === "estimated" ? `estimate $${job.estimate.usd ?? "?"}` : "estimate unknown");
  if (job.reservation) parts.push(`reservation $${job.reservation.usd} ${job.reservation.state}`);
  if (job.policy) {
    const approved = job.policy.approvedBy ? ` by ${job.policy.approvedBy.via} at ${job.policy.approvedBy.at}` : "";
    parts.push(`policy ${job.policy.outcome}${approved}`);
  }
  return parts.join(", ");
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
  if (job.estimate) console.log(`  estimate ${job.estimate.status === "estimated" ? `$${job.estimate.usd ?? "?"}` : "unknown"} (${job.estimate.basis})`);
  if (job.reservation) console.log(`  reservation $${job.reservation.usd} ${job.reservation.state}`);
  if (job.policy) {
    const rules = job.policy.rules.length > 0 ? ` (rules: ${job.policy.rules.join(", ")})` : "";
    const approved = job.policy.approvedBy ? `, approved by ${job.policy.approvedBy.via} at ${job.policy.approvedBy.at}` : "";
    console.log(`  policy ${job.policy.outcome}${rules}${approved}`);
  }
  if (job.state === "waiting_approval") {
    console.log(chalk.magenta(`  Waiting for approval: vibe job approve ${job.id}, or vibe job reject ${job.id} --reason '<why>'`));
  }
  if (job.receipt) {
    const receipt = job.receipt;
    console.log(`  receipt ${receipt.executionId} ${receipt.status}, validation ${receipt.validation.technical.status}, ${receipt.timing.durationMs} ms`);
  }
}

function printNote(note: string | undefined): void {
  if (note) console.log(chalk.yellow(`\n${note}`));
}

/** The JSON data of a cancel or retry: the job, the state directory, and the runtime URL when there was one. */
function mutationData(result: { job: Job; stateDir: string; runtimeUrl?: string }): Record<string, unknown> {
  return { job: result.job, stateDir: result.stateDir, ...(result.runtimeUrl !== undefined ? { runtimeUrl: result.runtimeUrl } : {}) };
}

export const jobCommand = new Command("job")
  .description("Submit, follow, cancel, and retry durable jobs on the local runtime")
  .addHelpText("after", `
A durable job runs one execution request (an operation and its --params, as
in vibe operation execute) on the local runtime, which keeps it going after
the submitting process exits and resumes or reconciles it after a restart.
Start the runtime first: vibe runtime start. Reads (inspect, list, events)
work without it. Submitting charges nothing; a paid operation records its
cost on the job and its take when it runs. Under an execution policy
(vibe policy show) a job reserves its estimate against the shared budget,
and a job over the approval threshold waits in waiting_approval until it
is approved or rejected.

Examples:
  $ vibe job submit image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ VIBEFRAME_RUNTIME_TOKEN=... vibe job submit image.generate --runtime-url http://127.0.0.1:4711 --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --wait --json
  $ vibe job inspect job_abc123 --json
  $ vibe job list --state waiting_external --json
  $ vibe job events job_abc123 --after 4 --json
  $ vibe job cancel job_abc123
  $ vibe job retry job_abc123 --acknowledge-unknown
  $ vibe job list --state waiting_approval
  $ vibe job approve job_abc123
  $ vibe job reject job_abc123 --reason "too expensive for a draft"
`);

jobCommand
  .command("submit")
  .description("Submit an operation as a durable job to the running runtime")
  .argument("<operation>", "Operation id, e.g. image.generate or video.generate")
  .option("--params <json>", "Operation parameters as a JSON object")
  .option("--idempotency-key <key>", "Same key and request returns the existing job; same key with a different request is refused")
  .option("--wait", "Wait until the job is finished (or its outcome is unknown) and print its final state")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--runtime-url <url>", RUNTIME_URL_SUBMIT_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (operation: string, options: RuntimeUrlOptions & { params?: unknown; idempotencyKey?: string; wait?: boolean }) => {
    const startedAt = Date.now();
    const params = parseParams(options.params);
    const target = targetOptions(options);
    const result = await run("job submit", () =>
      executeJobSubmit({
        operation,
        params,
        cwd: process.cwd(),
        via: "cli",
        ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.wait ? { wait: true } : {}),
        ...target,
      }),
    );
    const { job, replay, stateDir, waitTimedOut, runtimeUrl } = result;
    if (isJsonMode()) {
      // Submitting charges nothing: the runtime runs the job and records its cost on the job.
      outputSuccess({
        command: "job submit",
        startedAt,
        costUsd: 0,
        data: { job, replay, stateDir, ...(waitTimedOut ? { waitTimedOut } : {}), ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
      });
      return;
    }
    if (replay) console.log(chalk.dim("The idempotency key already names this job; nothing new was submitted."));
    printJob(job);
    if (!options.wait) console.log(chalk.dim(`  Follow it with: vibe job inspect ${job.id}${targetHint(options, result)}`));
  });

jobCommand
  .command("inspect")
  .description("Show one job: state, history, external id, artifacts, error, cost, and receipt")
  .argument("<id>", "Job id")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (id: string, options: RuntimeUrlOptions) => {
    const startedAt = Date.now();
    const target = targetOptions(options);
    const result = await run("job inspect", () => executeJobInspect({ id, ...target }));
    if (isJsonMode()) {
      const { job, stateDir, runtimeRunning, note, runtimeUrl } = result;
      outputSuccess({
        command: "job inspect",
        startedAt,
        costUsd: 0,
        data: { job, stateDir, runtimeRunning, ...(note ? { note } : {}), ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
      });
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
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (options: RuntimeUrlOptions & { state?: string }) => {
    const startedAt = Date.now();
    const target = targetOptions(options);
    const result = await run("job list", () =>
      executeJobList({
        ...(options.state !== undefined ? { state: options.state } : {}),
        ...target,
      }),
    );
    if (isJsonMode()) {
      const { jobs, counts, stateDir, runtimeRunning, note, runtimeUrl } = result;
      outputSuccess({
        command: "job list",
        startedAt,
        costUsd: 0,
        data: { jobs, counts, stateDir, runtimeRunning, ...(note ? { note } : {}), ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
      });
      return;
    }
    if (result.jobs.length === 0) console.log(chalk.dim(`No jobs${options.state ? ` in state ${options.state}` : ""} in ${result.stateDir}.`));
    for (const job of result.jobs) {
      const external = job.external ? `  ${job.external.provider} ${job.external.id}` : "";
      const accounting = accountingLine(job);
      console.log(`${job.id}  ${job.operation}  ${colorState(job.state)}  attempt ${job.attempts}${external}  ${chalk.dim(job.createdAt)}`);
      if (accounting) console.log(chalk.dim(`  ${accounting}`));
    }
    printNote(result.note);
  });

jobCommand
  .command("cancel")
  .description("Cancel a job; with a provider that cannot cancel, the job keeps its state and records why")
  .argument("<id>", "Job id")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (id: string, options: RuntimeUrlOptions) => {
    const startedAt = Date.now();
    const target = targetOptions(options);
    const result = await run("job cancel", () => executeJobCancel({ id, ...target }));
    if (isJsonMode()) {
      outputSuccess({ command: "job cancel", startedAt, costUsd: 0, data: mutationData(result) });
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
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (id: string, options: RuntimeUrlOptions & { acknowledgeUnknown?: boolean }) => {
    const startedAt = Date.now();
    const target = targetOptions(options);
    const result = await run("job retry", () =>
      executeJobRetry({
        id,
        acknowledgeUnknown: options.acknowledgeUnknown === true,
        ...target,
      }),
    );
    if (isJsonMode()) {
      // Retrying only queues the job; the runtime records what the new attempt costs.
      outputSuccess({ command: "job retry", startedAt, costUsd: 0, data: mutationData(result) });
      return;
    }
    printJob(result.job);
  });

jobCommand
  .command("approve")
  .description("Approve a job waiting for approval; the runtime then runs it (a paid operation is billed)")
  .argument("<id>", "Job id")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job approve", () =>
      executeJobApprove({ id, via: "cli", ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}) }),
    );
    if (isJsonMode()) {
      // Approving only queues the job; the runtime records what it costs when it runs.
      outputSuccess({ command: "job approve", startedAt, costUsd: 0, data: { job: result.job, stateDir: result.stateDir } });
      return;
    }
    printJob(result.job);
  });

jobCommand
  .command("reject")
  .description("Reject a job waiting for approval; it ends cancelled, nothing is sent, and its reservation is released")
  .argument("<id>", "Job id")
  .option("--reason <text>", "Why the job is rejected; recorded in the job's error")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (id: string, options: { reason?: string; stateDir?: string }) => {
    const startedAt = Date.now();
    const result = await run("job reject", () =>
      executeJobReject({
        id,
        via: "cli",
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
      }),
    );
    if (isJsonMode()) {
      outputSuccess({ command: "job reject", startedAt, costUsd: 0, data: { job: result.job, stateDir: result.stateDir } });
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
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .action(async (id: string, options: RuntimeUrlOptions & { after?: string | number }) => {
    const startedAt = Date.now();
    const target = targetOptions(options);
    const result = await run("job events", () =>
      executeJobEvents({
        id,
        ...(options.after !== undefined ? { after: Number(options.after) } : {}),
        ...target,
      }),
    );
    if (isJsonMode()) {
      const { jobId, state, events, stateDir, runtimeRunning, note, runtimeUrl } = result;
      outputSuccess({
        command: "job events",
        startedAt,
        costUsd: 0,
        data: { jobId, state, events, stateDir, runtimeRunning, ...(note ? { note } : {}), ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
      });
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

applyTiers(jobCommand, { submit: "high", inspect: "free", list: "free", cancel: "free", retry: "high", approve: "high", reject: "free", events: "free" });
