/**
 * `vibe runtime`: the local process that runs durable jobs.
 *
 * `start` runs in the foreground until SIGINT or SIGTERM, then stops
 * gracefully: it takes no new requests, lets in-flight work reach a safe
 * point, closes the job store, and releases the state directory. It prints
 * one ready line (one JSON line with --json) once it accepts requests. A
 * second runtime on the same state directory is refused with
 * `RUNTIME_ALREADY_RUNNING`. `status` answers without a runtime.
 *
 * `start` also serves the HTTP execution API (`/v1`), by default on
 * 127.0.0.1 and an ephemeral port behind a bearer token; the ready line
 * carries its URL (`apiUrl`), and the token itself only with
 * `--show-api-token`. Approving over HTTP takes the separate approval
 * token, which the ready line names only by its file. A non-loopback
 * `--api-host` with `--api-no-auth` is refused with `API_BIND_UNSAFE`
 * before anything binds.
 */

import { Command } from "commander";
import chalk from "chalk";

import { API_APPROVAL_TOKEN_ENV, API_TOKEN_ENV, ApiConfigError, DEFAULT_API_HOST } from "../api/config.js";
import { API_APPROVAL_TOKEN_FILE, API_TOKEN_FILE } from "../jobs/paths.js";
import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, failureFromError, isJsonMode, jobError, outputSuccess, usageError } from "./output.js";
import { RuntimeAlreadyRunningError } from "../jobs/lock.js";
import { DEFAULT_CONCURRENCY, DEFAULT_POLL_INTERVAL_MS, startRuntime, type RuntimeHandle } from "../runtime/runtime.js";
import { executeRuntimeStatus } from "../runtime/executors.js";
import { writeStdout } from "../utils/stdout-guard.js";

const STATE_DIR_HELP = "Runtime state directory (default: $VIBEFRAME_RUNTIME_DIR or ~/.vibeframe/runtime)";

function positiveInteger(flag: string, raw: string | number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) exitWithError(usageError(`${flag} must be a positive integer, got "${String(raw)}".`));
  return value;
}

function collectRoot(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

function statusHint(stateDir: string, explicit: boolean): string {
  return `Check it with: vibe runtime status${explicit ? ` --state-dir ${stateDir}` : ""}`;
}

export const runtimeCommand = new Command("runtime")
  .description("Run the local runtime that executes durable jobs, and check whether it is running")
  .addHelpText("after", `
The runtime is the only process that writes a state directory (the job
journal, its lock, and the content-addressed artifact store). It runs jobs
with bounded concurrency, independently of the process that submitted them,
and on start resumes or reconciles what a stopped runtime left in flight.
Clients reach it over 127.0.0.1 with a per-runtime token kept in the
owner-only state directory.

The runtime also serves the HTTP execution API under /v1 (default
${DEFAULT_API_HOST} on an ephemeral port; the ready line prints apiUrl).
Every request needs "Authorization: Bearer <token>". The token is
${API_TOKEN_ENV} when set, else the content of --api-token-file, else of
<state-dir>/${API_TOKEN_FILE}, which is generated owner-only (0600) on the
first start and reused after. --api-no-auth turns the token off and is
refused (API_BIND_UNSAFE) unless --api-host is a loopback address.
Approving a job over HTTP takes a second token, the approval token:
${API_APPROVAL_TOKEN_ENV} when set, else --api-approval-token-file, else
<state-dir>/${API_APPROVAL_TOKEN_FILE}, made the same way. It opens no other
route, so hand an agent the API token and it cannot approve its own spend;
--show-api-token never prints it, and without auth nothing approves over
HTTP. A request from a web page (one with an Origin header) is refused. An API
job's files stay in its runtime workspace, the artifact store, and the
directories given with --api-allow-root.

Local jobs (FFmpeg work and local providers) are bounded separately by
--local-concurrency, by default min(concurrency, CPUs / 2, memory GiB / 2)
and at least 1; a local job over the limit waits queued while remote jobs
still start. "vibe runtime status --json" and GET /v1/runtime/capabilities
report the limit with the FFmpeg tools, CPU count, memory, free disk and
configured local endpoints.

Examples:
  $ vibe runtime start
  $ vibe runtime start --state-dir ./.vibe-runtime --concurrency 2 --json
  $ vibe runtime start --concurrency 8 --local-concurrency 2
  $ vibe runtime start --api-port 8787 --api-allow-root ./media
  $ vibe runtime status --json
`);

runtimeCommand
  .command("start")
  .description("Start the runtime in the foreground until SIGINT or SIGTERM")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--concurrency <n>", `How many jobs run at once (default ${DEFAULT_CONCURRENCY})`)
  .option(
    "--local-concurrency <n>",
    "How many local jobs (FFmpeg work, local providers) run at once, at most --concurrency; more wait queued while remote jobs still start (default: derived from CPUs and memory)",
  )
  .option("--poll-interval <ms>", `How often queued jobs start and waiting jobs are polled, in ms (default ${DEFAULT_POLL_INTERVAL_MS})`)
  .option("--api-host <host>", `Address the HTTP execution API binds (default ${DEFAULT_API_HOST})`)
  .option("--api-port <port>", "Port of the HTTP execution API (default 0: an ephemeral port)")
  .option("--api-token-file <file>", `File holding the API bearer token, created owner-only when missing (default <state-dir>/${API_TOKEN_FILE}; ${API_TOKEN_ENV} wins)`)
  .option(
    "--api-approval-token-file <file>",
    `File holding the approval token, the only credential that approves over HTTP, created owner-only when missing (default <state-dir>/${API_APPROVAL_TOKEN_FILE}; ${API_APPROVAL_TOKEN_ENV} wins)`,
  )
  .option("--api-allow-root <dir>", "Directory an API caller's files may be read from and written to (repeatable)", collectRoot)
  .option("--api-no-auth", "Serve the API without a token; refused unless --api-host is a loopback address")
  .option("--show-api-token", "Print the API token in the ready line (never the approval token)")
  .action(async (options: {
    stateDir?: string;
    concurrency?: string | number;
    localConcurrency?: string | number;
    pollInterval?: string | number;
    apiHost?: string;
    apiPort?: string;
    apiTokenFile?: string;
    apiApprovalTokenFile?: string;
    apiAllowRoot?: string[];
    apiNoAuth?: boolean;
    showApiToken?: boolean;
  }) => {
    const startedAt = Date.now();
    const concurrency = positiveInteger("--concurrency", options.concurrency, DEFAULT_CONCURRENCY);
    const pollIntervalMs = positiveInteger("--poll-interval", options.pollInterval, DEFAULT_POLL_INTERVAL_MS);
    const localConcurrency = options.localConcurrency === undefined ? undefined : positiveInteger("--local-concurrency", options.localConcurrency, concurrency);
    if (localConcurrency !== undefined && localConcurrency > concurrency) {
      exitWithError(usageError(`--local-concurrency (${localConcurrency}) must not be above --concurrency (${concurrency}).`));
    }
    const explicit = options.stateDir !== undefined;

    let runtime: RuntimeHandle;
    try {
      runtime = await startRuntime({
        ...(explicit ? { stateDir: options.stateDir } : {}),
        concurrency,
        ...(localConcurrency !== undefined ? { localConcurrency } : {}),
        pollIntervalMs,
        log: (message) => process.stderr.write(`[runtime] ${message}\n`),
        api: {
          ...(options.apiHost !== undefined ? { host: options.apiHost } : {}),
          ...(options.apiPort !== undefined ? { port: /^\d+$/.test(options.apiPort) ? Number(options.apiPort) : NaN } : {}),
          ...(options.apiTokenFile !== undefined ? { tokenFile: options.apiTokenFile } : {}),
          ...(options.apiApprovalTokenFile !== undefined ? { approvalTokenFile: options.apiApprovalTokenFile } : {}),
          ...(options.apiAllowRoot !== undefined ? { allowedRoots: options.apiAllowRoot } : {}),
          auth: options.apiNoAuth !== true,
        },
      });
    } catch (error) {
      if (error instanceof ApiConfigError) exitWithError(error.failure);
      if (error instanceof RuntimeAlreadyRunningError) {
        exitWithError(
          jobError(
            "RUNTIME_ALREADY_RUNNING",
            `${error.message}.`,
            error.responding ? statusHint(error.stateDir, explicit) : `Stop it first (kill ${error.pid}), then start again.`,
            { pid: error.pid, stateDir: error.stateDir, responding: error.responding },
          ),
        );
      }
      exitWithError(failureFromError(error, "Runtime start failed", { fallback: "general" }));
    }

    const ready = {
      pid: runtime.pid,
      host: runtime.host,
      port: runtime.port,
      stateDir: runtime.stateDir,
      runtimeId: runtime.runtimeId,
      concurrency,
      localConcurrency: runtime.localConcurrency,
      pollIntervalMs,
      recovery: runtime.recovery,
      apiUrl: runtime.api.url,
      ...(runtime.api.tokenFile !== null ? { apiTokenFile: runtime.api.tokenFile } : {}),
      ...(runtime.api.approvalTokenFile !== null ? { apiApprovalTokenFile: runtime.api.approvalTokenFile } : {}),
      ...(options.showApiToken && runtime.api.token !== null ? { apiToken: runtime.api.token } : {}),
    };
    if (isJsonMode()) {
      // One line, so a supervisor reading the first line of stdout gets the whole envelope.
      writeStdout(
        JSON.stringify({ command: "runtime start", elapsedMs: Math.max(0, Date.now() - startedAt), costUsd: 0, warnings: [], data: ready }),
      );
    } else {
      const recovered = runtime.recovery.actions.length + runtime.recovery.resumed.length;
      console.log(
        `${chalk.green("Runtime ready")}  ${runtime.runtimeId}  pid ${runtime.pid}  ${runtime.host}:${runtime.port}  ${runtime.stateDir}  concurrency ${concurrency}  local concurrency ${runtime.localConcurrency.limit} (${runtime.localConcurrency.source})${recovered > 0 ? `  recovered ${recovered} job(s)` : ""}`,
      );
      const auth =
        runtime.api.token === null
          ? "no token"
          : runtime.api.tokenFile !== null
            ? `token in ${runtime.api.tokenFile}`
            : `token from ${API_TOKEN_ENV}`;
      const approval =
        runtime.api.approvalToken === null
          ? "nothing approves over HTTP"
          : runtime.api.approvalTokenFile !== null
            ? `approval token in ${runtime.api.approvalTokenFile}`
            : `approval token from ${API_APPROVAL_TOKEN_ENV}`;
      console.log(`  API ${runtime.api.url}  ${auth}  ${approval}${options.showApiToken && runtime.api.token !== null ? `  token ${runtime.api.token}` : ""}`);
    }

    const signal = await new Promise<NodeJS.Signals>((resolve) => {
      const onSignal = (received: NodeJS.Signals) => {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        resolve(received);
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
    });
    process.stderr.write(`[runtime] ${signal}: stopping; in-flight work reaches a safe point first.\n`);
    await runtime.stop();
    process.stderr.write("[runtime] stopped.\n");
  });

runtimeCommand
  .command("status")
  .description("Show whether a runtime is running on the state directory, its job counts, and what the machine can run locally")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .action(async (options: { stateDir?: string }) => {
    const startedAt = Date.now();
    let status: Awaited<ReturnType<typeof executeRuntimeStatus>>;
    try {
      status = await executeRuntimeStatus(options.stateDir !== undefined ? { stateDir: options.stateDir } : {});
    } catch (error) {
      exitWithError(failureFromError(error, "runtime status failed", { fallback: "general" }));
    }
    const data: Record<string, unknown> = { ...status };
    delete data.success;
    if (isJsonMode()) {
      outputSuccess({ command: "runtime status", startedAt, costUsd: 0, data });
      return;
    }
    if (status.running) {
      console.log(
        `${chalk.green("Runtime running")}  pid ${status.pid}${status.port !== undefined ? `  port ${status.port}` : ""}${status.apiUrl !== undefined ? `  API ${status.apiUrl}` : ""}  ${status.stateDir}`,
      );
    } else {
      console.log(`${chalk.yellow("No runtime running")} on ${status.stateDir}.`);
      if (status.startHint) console.log(chalk.dim(`  Start one with: ${status.startHint}`));
    }
    if (status.runtimeId !== undefined) console.log(`  runtime id: ${status.runtimeId}`);
    const counts = Object.entries(status.counts).filter(([, n]) => n > 0);
    console.log(`  jobs: ${counts.length > 0 ? counts.map(([state, n]) => `${state} ${n}`).join(", ") : "none"}`);
    const local = status.capabilities;
    const tool = (name: string, t: { available: boolean; version: string | null }) => `${name} ${t.available ? (t.version ?? "available") : "missing"}`;
    const gib = (bytes: number | null) => (bytes === null ? "unknown" : `${(bytes / 1024 ** 3).toFixed(1)} GiB`);
    console.log(
      `  local: ${tool("ffmpeg", local.ffmpeg)}, ${tool("ffprobe", local.ffprobe)}, ${local.cpuCount} CPUs, memory ${gib(local.memory.totalBytes)} (free ${gib(local.memory.freeBytes)}), disk free ${gib(local.disk.freeBytes)}, local concurrency ${local.localConcurrency.limit} (${local.localConcurrency.source})`,
    );
    for (const endpoint of local.localEndpoints) {
      const state = endpoint.valid ? (endpoint.reachable ? "reachable" : "unreachable") : `invalid: ${endpoint.problem ?? ""}`;
      console.log(`  ${endpoint.kind} endpoint ${endpoint.origin ?? "(not a URL)"} from ${endpoint.source}: ${state}`);
    }
  });

applyTiers(runtimeCommand, { start: "free", status: "free" });
