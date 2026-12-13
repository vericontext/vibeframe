/**
 * `vibe runtime`: the local process that runs durable jobs.
 *
 * `start` runs in the foreground until SIGINT or SIGTERM, then stops
 * gracefully: it takes no new requests, lets in-flight work reach a safe
 * point, closes the job store, and releases the state directory. It prints
 * one ready line (one JSON line with --json) once it accepts requests. A
 * second runtime on the same state directory is refused with
 * `RUNTIME_ALREADY_RUNNING`. `status` answers without a runtime.
 */

import { Command } from "commander";
import chalk from "chalk";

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

Examples:
  $ vibe runtime start
  $ vibe runtime start --state-dir ./.vibe-runtime --concurrency 2 --json
  $ vibe runtime status --json
`);

runtimeCommand
  .command("start")
  .description("Start the runtime in the foreground until SIGINT or SIGTERM")
  .option("--state-dir <dir>", STATE_DIR_HELP)
  .option("--concurrency <n>", `How many jobs run at once (default ${DEFAULT_CONCURRENCY})`)
  .option("--poll-interval <ms>", `How often queued jobs start and waiting jobs are polled, in ms (default ${DEFAULT_POLL_INTERVAL_MS})`)
  .action(async (options: { stateDir?: string; concurrency?: string | number; pollInterval?: string | number }) => {
    const startedAt = Date.now();
    const concurrency = positiveInteger("--concurrency", options.concurrency, DEFAULT_CONCURRENCY);
    const pollIntervalMs = positiveInteger("--poll-interval", options.pollInterval, DEFAULT_POLL_INTERVAL_MS);
    const explicit = options.stateDir !== undefined;

    let runtime: RuntimeHandle;
    try {
      runtime = await startRuntime({
        ...(explicit ? { stateDir: options.stateDir } : {}),
        concurrency,
        pollIntervalMs,
        log: (message) => process.stderr.write(`[runtime] ${message}\n`),
      });
    } catch (error) {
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
      concurrency,
      pollIntervalMs,
      recovery: runtime.recovery,
    };
    if (isJsonMode()) {
      // One line, so a supervisor reading the first line of stdout gets the whole envelope.
      writeStdout(
        JSON.stringify({ command: "runtime start", elapsedMs: Math.max(0, Date.now() - startedAt), costUsd: 0, warnings: [], data: ready }),
      );
    } else {
      const recovered = runtime.recovery.actions.length + runtime.recovery.resumed.length;
      console.log(
        `${chalk.green("Runtime ready")}  pid ${runtime.pid}  ${runtime.host}:${runtime.port}  ${runtime.stateDir}  concurrency ${concurrency}${recovered > 0 ? `  recovered ${recovered} job(s)` : ""}`,
      );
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
  .description("Show whether a runtime is running on the state directory, and its job counts")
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
      console.log(`${chalk.green("Runtime running")}  pid ${status.pid}${status.port !== undefined ? `  port ${status.port}` : ""}  ${status.stateDir}`);
    } else {
      console.log(`${chalk.yellow("No runtime running")} on ${status.stateDir}.`);
      if (status.startHint) console.log(chalk.dim(`  Start one with: ${status.startHint}`));
    }
    const counts = Object.entries(status.counts).filter(([, n]) => n > 0);
    console.log(`  jobs: ${counts.length > 0 ? counts.map(([state, n]) => `${state} ${n}`).join(", ") : "none"}`);
  });

applyTiers(runtimeCommand, { start: "free", status: "free" });
