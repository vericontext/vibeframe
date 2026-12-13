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
 *
 * `--runtime-profile <name>` (or `$VIBEFRAME_RUNTIME_PROFILE`) names a
 * runtime defined under `runtimes.<name>` in the user config: its URL and
 * where its token is (`config/runtime-profiles.ts`). The token is read
 * when the command runs and goes only to the profile's URL; neither
 * `--runtime-token` nor `$VIBEFRAME_RUNTIME_TOKEN` is ever sent to it.
 *
 * Which runtime a command talks to, first match wins:
 *   1. a flag: `--runtime-profile`, `--runtime-url` or `--state-dir`, at
 *      most one of them (two are a usage error, since they name two
 *      runtimes), and `--runtime-token` only with `--runtime-url` or
 *      `$VIBEFRAME_RUNTIME_URL`;
 *   2. the environment: `$VIBEFRAME_RUNTIME_PROFILE` or
 *      `$VIBEFRAME_RUNTIME_URL` (both set is a usage error);
 *   3. the local state directory (`$VIBEFRAME_RUNTIME_DIR` or the default).
 * A usage error is reported before any request is sent.
 *
 * `submit` attaches the caller's opaque context with
 * `--caller-application`, `--caller-correlation-id` and
 * `--caller-project-ref`, and `list --correlation-id` finds the jobs
 * submitted with a correlation id, locally and over HTTP alike.
 *
 * `submit` takes the routing flags of `vibe operation` (`--routing`,
 * `--routing-policy`, `--prefer`, `--execution`, `--max-cost-usd`): the
 * job keeps the routing member, records the decision as `routing`, and may
 * fall back to the next eligible provider after a retryable failure when
 * the budget and the approval policy allow it.
 *
 * `submit --outcome <json>` gives the request's outcome contract: what the
 * output must be, how many attempts may try to meet it and what they may
 * cost together. The runtime measures each attempt and may submit the
 * same request again within those bounds; a job whose output still misses
 * the contract ends `failed` with `OUTCOME_UNMET` and a `partial` receipt,
 * and `inspect` (and `submit --wait`) report it as not completed, with
 * the four verdicts, the stop reason and each attempt.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { parseParams } from "./_shared/parse-params.js";
import { addOutcomeOptions, jobOutcomeLines, outcomeFromFlags, outcomeLines, type OutcomeFlags } from "./_shared/outcome-options.js";
import { addRoutingOptions, exitWithRefusal, routingFromFlags, routingLines, type RoutingFlags } from "./_shared/routing-options.js";
import { exitWithError, failureFromError, isJsonMode, jobError, outputSuccess, usageError, type ExecutorFailure } from "./output.js";
import type { RuntimeTarget } from "../api/client.js";
import { RUNTIME_PROFILE_ENV, resolveRuntimeProfile } from "../config/runtime-profiles.js";
import type { CallerContext } from "../execution/contract.js";
import type { Job, JobEvent } from "../jobs/store.js";
import { OUTCOME_UNMET } from "../runtime/engine.js";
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
  "Talk to a runtime by its HTTP API URL (its apiUrl) instead of a state directory (default: $VIBEFRAME_RUNTIME_URL); cannot be combined with --state-dir or --runtime-profile";
const RUNTIME_URL_SUBMIT_HELP = `${RUNTIME_URL_HELP}. A relative output in --params then resolves in the runtime's job workspace, not this directory`;
const RUNTIME_TOKEN_HELP =
  "The runtime API's bearer token for --runtime-url. $VIBEFRAME_RUNTIME_TOKEN, which keeps it out of the process list, is sent only to $VIBEFRAME_RUNTIME_URL, never to a --runtime-url or a runtime profile";
const RUNTIME_PROFILE_HELP =
  "Talk to the runtime a named profile in the user config points to (runtimes.<name>: url, and tokenEnv or tokenFile), with that profile's token only (default: $VIBEFRAME_RUNTIME_PROFILE); cannot be combined with --runtime-url, --state-dir or --runtime-token";

interface RuntimeUrlOptions {
  runtimeUrl?: string;
  runtimeToken?: string;
  runtimeProfile?: string;
  stateDir?: string;
}

const envValue = (name: string): string | undefined => process.env[name] || undefined;

/** Resolve a named profile into its runtime, or exit with its usage error before anything is sent. */
async function profileTarget(name: string, from: string, options: RuntimeUrlOptions): Promise<{ runtime: RuntimeTarget }> {
  if (options.runtimeToken !== undefined) {
    exitWithError(
      usageError(
        `--runtime-token is not sent to a runtime profile (${from} names "${name}"); the profile gives its own token.`,
        "Drop --runtime-token, or set tokenEnv or tokenFile in the profile.",
      ),
    );
  }
  const resolved = await resolveRuntimeProfile(name);
  if (!resolved.ok) exitWithError(resolved.failure);
  return { runtime: resolved.target };
}

/**
 * The runtime to reach by URL, or undefined for the state directory (the
 * order is in this file's header). Explicit flags win over the
 * environment; two flags that name runtimes, or two environment variables
 * that do, are a usage error. $VIBEFRAME_RUNTIME_TOKEN is used only with
 * $VIBEFRAME_RUNTIME_URL, and a profile's token only with its URL.
 */
async function runtimeTarget(options: RuntimeUrlOptions): Promise<{ runtime?: RuntimeTarget }> {
  const flags = [
    options.runtimeProfile !== undefined ? "--runtime-profile" : undefined,
    options.runtimeUrl !== undefined ? "--runtime-url" : undefined,
    options.stateDir !== undefined ? "--state-dir" : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  if (flags.length > 1) {
    exitWithError(
      usageError(
        `${flags.join(" and ")} name different runtimes; give one of them.`,
        "Use --runtime-profile or --runtime-url for a runtime reached over HTTP, or --state-dir for one on this machine.",
      ),
    );
  }
  if (options.runtimeProfile !== undefined) return profileTarget(options.runtimeProfile, "--runtime-profile", options);
  if (options.runtimeUrl !== undefined) {
    return { runtime: { url: options.runtimeUrl, ...(options.runtimeToken !== undefined ? { token: options.runtimeToken } : {}) } };
  }
  if (options.stateDir !== undefined) return {};

  const profile = envValue(RUNTIME_PROFILE_ENV);
  const url = envValue("VIBEFRAME_RUNTIME_URL");
  if (profile !== undefined && url !== undefined) {
    exitWithError(
      usageError(
        `$${RUNTIME_PROFILE_ENV} and $VIBEFRAME_RUNTIME_URL name different runtimes; set one of them.`,
        "Unset one, or name the runtime for this command with --runtime-profile, --runtime-url or --state-dir.",
      ),
    );
  }
  if (profile !== undefined) return profileTarget(profile, `$${RUNTIME_PROFILE_ENV}`, options);
  if (url === undefined) return {};
  // The environment's token belongs to the environment's URL only.
  const token = options.runtimeToken ?? envValue("VIBEFRAME_RUNTIME_TOKEN");
  return { runtime: { url, ...(token !== undefined ? { token } : {}) } };
}

/** The local state directory, or the runtime URL, for an executor call. */
async function targetOptions(options: RuntimeUrlOptions): Promise<{ stateDir?: string; runtime?: RuntimeTarget }> {
  const target = await runtimeTarget(options);
  if (target.runtime) return target;
  return options.stateDir !== undefined ? { stateDir: options.stateDir } : {};
}

/** The flag that names the same runtime again, for a follow-up hint. */
function targetHint(options: RuntimeUrlOptions, result: { stateDir: string; runtimeUrl?: string }): string {
  if (result.runtimeUrl !== undefined) {
    if (options.runtimeProfile !== undefined) return ` --runtime-profile ${options.runtimeProfile}`;
    return options.runtimeUrl !== undefined ? ` --runtime-url ${result.runtimeUrl}` : "";
  }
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
  // A refusal routing explains (NO_ELIGIBLE_PROVIDER, PROVIDER_NOT_ELIGIBLE) prints each candidate's reason first.
  if (!result.success) exitWithRefusal(result.failure);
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
  if (job.caller) {
    const fields = Object.entries(job.caller).map(([name, value]) => `${name} ${JSON.stringify(value)}`);
    if (fields.length > 0) console.log(`  caller ${fields.join(", ")}`);
  }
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
  // A job submitted with a routing member shows how its provider was chosen.
  if (job.request.routing !== undefined && job.routing) for (const line of routingLines(job.routing)) console.log(chalk.dim(line));
  if (job.state === "waiting_approval") {
    console.log(chalk.magenta(`  Waiting for approval: vibe job approve ${job.id}, or vibe job reject ${job.id} --reason '<why>'`));
  }
  if (job.receipt) {
    const receipt = job.receipt;
    console.log(`  receipt ${receipt.executionId} ${receipt.status}, validation ${receipt.validation.technical.status}, ${receipt.timing.durationMs} ms`);
  }
  // A job under an outcome contract: the receipt's outcome section once it ended, else the attempts its loop recorded so far.
  const outcome = job.receipt?.outcome ? outcomeLines(job.receipt.outcome) : job.outcome ? jobOutcomeLines(job.outcome) : [];
  for (const line of outcome) console.log(line);
  if (job.error?.code === OUTCOME_UNMET) {
    console.log(chalk.red("  Not completed: its output does not meet the outcome contract. The artifacts above are kept; the receipt is partial."));
  }
}

function printNote(note: string | undefined): void {
  if (note) console.log(chalk.yellow(`\n${note}`));
}

interface SubmitOptions extends RuntimeUrlOptions, RoutingFlags, OutcomeFlags {
  params?: unknown;
  idempotencyKey?: string;
  wait?: boolean;
  callerApplication?: string;
  callerCorrelationId?: string;
  callerProjectRef?: string;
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

With no provider in --params, the routing flags choose one: --routing-policy
cheapest or --prefer a,b, --execution for where it may run, --max-cost-usd
for the most one run may cost. The job records the decision; after a
retryable provider failure it may move to the next eligible provider when
the remaining budget covers its estimate. A provider named in --params is
never replaced.

--outcome '<json>' states what the output must be (requirements), how many
attempts may try to meet it (attempts.max) and what they may cost together
(maxSpendUsd). The runtime measures each attempt and submits the same
request again only for a failure another attempt may fix, within those
bounds, the shared budget and the approval policy. A job that ends without
meeting it is failed with OUTCOME_UNMET and a partial receipt.

A runtime on another machine is reached with --runtime-url, or by a named
profile (--runtime-profile <name> or $VIBEFRAME_RUNTIME_PROFILE) defined in
the user config as runtimes.<name>: url, and tokenEnv or tokenFile (an
owner-only file). The profile's token goes only to its url.

Examples:
  $ vibe job submit image.generate --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ VIBEFRAME_RUNTIME_TOKEN=... vibe job submit image.generate --runtime-url http://127.0.0.1:4711 --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --wait --json
  $ vibe job submit image.generate --runtime-profile studio --caller-application my-app --caller-correlation-id req-42 --params '{"provider":"mock","prompt":"test","width":640,"height":360,"output":"gen.png"}' --json
  $ vibe job list --runtime-profile studio --correlation-id req-42 --json
  $ vibe job submit image.generate --params '{"prompt":"test","output":"gen.png"}' --routing-policy cheapest --max-cost-usd 0.10 --json
  $ vibe job submit video.generate --params '{"provider":"mock","prompt":"test","image":"gen.png","duration":2,"output":"clip.mp4"}' --outcome '{"requirements":{"durationSeconds":{"min":1,"max":3}},"attempts":{"max":2}}' --wait --json
  $ vibe job inspect job_abc123 --json
  $ vibe job list --state waiting_external --json
  $ vibe job events job_abc123 --after 4 --json
  $ vibe job cancel job_abc123
  $ vibe job retry job_abc123 --acknowledge-unknown
  $ vibe job list --state waiting_approval
  $ vibe job approve job_abc123
  $ vibe job reject job_abc123 --reason "too expensive for a draft"
`);

/** The states `submit --wait` ends in that are not success: it exits with JOB_NOT_COMPLETED. */
const NOT_COMPLETED: ReadonlySet<string> = new Set(["failed", "cancelled", "unknown_external_state"]);

const submitCommand = jobCommand
  .command("submit")
  .description("Submit an operation as a durable job to the running runtime")
  .argument("<operation>", "Operation id, e.g. image.generate or video.generate")
  .option("--params <json>", "Operation parameters as a JSON object")
  .option("--idempotency-key <key>", "Same key and request returns the existing job; same key with a different request is refused")
  .option("--wait", "Wait until the job is finished (or its outcome is unknown) and print its final state; a job that ends failed, cancelled or unknown exits 1 with JOB_NOT_COMPLETED and the job in data")
  .option("--caller-application <name>", "Caller context: the submitting application's name, stored on the job verbatim and copied to its events and receipt")
  .option("--caller-correlation-id <id>", "Caller context: the caller's correlation id for the job; vibe job list --correlation-id finds it")
  .option("--caller-project-ref <ref>", "Caller context: the caller's own reference to the project the job belongs to, stored verbatim and never interpreted")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--runtime-url <url>", RUNTIME_URL_SUBMIT_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP);
addOutcomeOptions(addRoutingOptions(submitCommand)).action(async (operation: string, options: SubmitOptions) => {
  const startedAt = Date.now();
  const params = parseParams(options.params);
  const routing = routingFromFlags(options);
  const outcome = outcomeFromFlags(options);
  const target = await targetOptions(options);
  const caller: CallerContext = {
    ...(options.callerApplication !== undefined ? { application: options.callerApplication } : {}),
    ...(options.callerCorrelationId !== undefined ? { correlationId: options.callerCorrelationId } : {}),
    ...(options.callerProjectRef !== undefined ? { externalProjectRef: options.callerProjectRef } : {}),
  };
  const result = await run("job submit", () =>
    executeJobSubmit({
      operation,
      params,
      cwd: process.cwd(),
      via: "cli",
      ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
      ...(Object.keys(caller).length > 0 ? { caller } : {}),
      ...(routing !== undefined ? { routing } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
      ...(options.wait ? { wait: true } : {}),
      ...target,
    }),
  );
  const { job, replay, stateDir, waitTimedOut, runtimeUrl } = result;
  if (options.wait && !waitTimedOut && NOT_COMPLETED.has(job.state)) {
    // As `vibe workflow ... --wait` does: a job that ended without completing is an error exit, with the job in data.
    if (!isJsonMode()) printJob(job);
    exitWithError(
      jobError(
        "JOB_NOT_COMPLETED",
        `Job ${job.id} ended ${job.state}${job.error ? `: ${job.error.code}: ${job.error.message}` : "."}`,
        `See why with: vibe job inspect ${job.id}${targetHint(options, result)}`,
        { job, replay, stateDir, ...(runtimeUrl !== undefined ? { runtimeUrl } : {}) },
      ),
    );
  }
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
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP)
  .action(async (id: string, options: RuntimeUrlOptions) => {
    const startedAt = Date.now();
    const target = await targetOptions(options);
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
  .description("List durable jobs, optionally only those in one state or with one correlation id")
  .option("--state <state>", "Only jobs in this state, e.g. queued, waiting_external, completed")
  .option("--correlation-id <id>", "Only jobs submitted with this correlation id (the top-level one, else the caller context's), compared exactly")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--runtime-url <url>", RUNTIME_URL_HELP)
  .option("--runtime-token <token>", RUNTIME_TOKEN_HELP)
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP)
  .action(async (options: RuntimeUrlOptions & { state?: string; correlationId?: string }) => {
    const startedAt = Date.now();
    const target = await targetOptions(options);
    const result = await run("job list", () =>
      executeJobList({
        ...(options.state !== undefined ? { state: options.state } : {}),
        ...(options.correlationId !== undefined ? { correlationId: options.correlationId } : {}),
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
    if (result.jobs.length === 0) {
      const which = `${options.state ? ` in state ${options.state}` : ""}${options.correlationId !== undefined ? ` with correlation id ${options.correlationId}` : ""}`;
      console.log(chalk.dim(`No jobs${which} in ${result.stateDir}.`));
    }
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
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP)
  .action(async (id: string, options: RuntimeUrlOptions) => {
    const startedAt = Date.now();
    const target = await targetOptions(options);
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
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP)
  .action(async (id: string, options: RuntimeUrlOptions & { acknowledgeUnknown?: boolean }) => {
    const startedAt = Date.now();
    const target = await targetOptions(options);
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
  .option("--runtime-profile <name>", RUNTIME_PROFILE_HELP)
  .action(async (id: string, options: RuntimeUrlOptions & { after?: string | number }) => {
    const startedAt = Date.now();
    const target = await targetOptions(options);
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
