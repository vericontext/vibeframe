/**
 * A test harness for workflow runs: an in-process runtime with a short
 * poll interval on the fake provider network, with the simulated async
 * video provider (Grok and Runway, fake keys) installed, in a fresh
 * working and state directory. Test-only: nothing in `src/index.ts`
 * imports it.
 *
 * Waits are bounded and read state (`until`); nothing sleeps a fixed time.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

import type { ExecutorFailure } from "../commands/output.js";
import type { WorkflowRunRecord } from "../jobs/workflow-runs.js";
import { writePolicy } from "../policy/policy.js";
import type { JobEngineHooks } from "../runtime/engine.js";
import { startRuntime, type RuntimeHandle } from "../runtime/runtime.js";
import { executeWorkflowInspect, executeWorkflowRun, type WorkflowInspectResult, type WorkflowRunOptions, type WorkflowRunResult } from "../workflow/executors.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork, type SimulateAsyncVideoOptions, type SimulatedAsyncVideo } from "./fake-provider-network.js";

const SCHEMAS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");

/** The fake keys the harness sets; no receipt or error may carry them. */
export const HARNESS_KEYS = { XAI_API_KEY: "harness-xai-key", RUNWAY_API_SECRET: "harness-runway-key" };

/** Validate a workflow receipt against the committed schema (which references the execution receipt schema). */
export function workflowReceiptValidator(): ((receipt: unknown) => boolean) & { errors?: unknown } {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  ajv.addSchema(JSON.parse(readFileSync(join(SCHEMAS, "execution", "receipt.schema.json"), "utf-8")) as Record<string, unknown>);
  return ajv.compile(JSON.parse(readFileSync(join(SCHEMAS, "workflow", "receipt.schema.json"), "utf-8")) as Record<string, unknown>);
}

/** Poll `read` until it returns a truthy value, or fail after `timeoutMs`. */
export async function until<T>(read: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}

export interface WorkflowHarnessOptions {
  simulate?: SimulateAsyncVideoOptions;
  /** An execution policy for the state directory. */
  policy?: Record<string, unknown>;
  concurrency?: number;
  /** How many local jobs (mock and FFmpeg steps) run at once; default: derived from the machine, as for `vibe runtime start`. */
  localConcurrency?: number;
  hooks?: JobEngineHooks;
}

export interface WorkflowHarness {
  readonly root: string;
  /** The working directory runs start from. */
  readonly cwd: string;
  readonly stateDir: string;
  readonly net: FakeProviderNetwork;
  readonly sim: SimulatedAsyncVideo;
  readonly runtime: RuntimeHandle;
  /** Write a workflow file into the working directory and return its name. */
  file(name: string, yaml: string): string;
  /** Run (or resume) a workflow file through the executor `vibe run` uses, waiting with a short poll. */
  run(file: string, options?: Partial<WorkflowRunOptions>): Promise<WorkflowRunResult | ExecutorFailure>;
  inspect(runId: string): Promise<WorkflowInspectResult>;
  /** The run record as the store holds it now. */
  record(runId: string): WorkflowRunRecord;
  /** Wait until the run reaches one of `statuses`. */
  untilStatus(runId: string, statuses: WorkflowRunRecord["status"][]): Promise<WorkflowRunRecord>;
  /** Stop the runtime gracefully and start a new one on the same state directory. */
  restart(): Promise<RuntimeHandle>;
  close(): Promise<void>;
}

export async function openWorkflowHarness(options: WorkflowHarnessOptions = {}): Promise<WorkflowHarness> {
  const savedEnv = { ...process.env };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workflow-")));
  const cwd = join(root, "work");
  const stateDir = join(root, "state");
  mkdirSync(cwd);
  Object.assign(process.env, HARNESS_KEYS, { VIBE_TAKES: "off" });
  const net = createFakeProviderNetwork();
  net.install();
  const sim = simulateAsyncVideoProvider(net, options.simulate);
  if (options.policy) {
    const written = writePolicy(stateDir, options.policy);
    if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
  }
  const start = () => startRuntime({ stateDir, pollIntervalMs: 20, ...(options.concurrency ? { concurrency: options.concurrency } : {}), ...(options.localConcurrency ? { localConcurrency: options.localConcurrency } : {}), ...(options.hooks ? { hooks: options.hooks } : {}) });
  let runtime = await start();

  const harness: WorkflowHarness = {
    root,
    cwd,
    stateDir,
    net,
    sim,
    get runtime() {
      return runtime;
    },
    file(name, yaml) {
      writeFileSync(join(cwd, name), yaml);
      return name;
    },
    run(file, extra = {}) {
      return executeWorkflowRun({ file, cwd, via: "cli", stateDir, waitPollMs: 10, waitTimeoutMs: 20_000, ...extra });
    },
    async inspect(runId) {
      const inspected = await executeWorkflowInspect({ stateDir, runId });
      if (!inspected.success) throw new Error(`${inspected.failure.code}: ${inspected.failure.error}`);
      return inspected;
    },
    record(runId) {
      const run = runtime.store.getWorkflowRun(runId);
      if (!run) throw new Error(`no workflow run ${runId}`);
      return run;
    },
    untilStatus(runId, statuses) {
      return until(() => {
        const run = runtime.store.getWorkflowRun(runId);
        return run && statuses.includes(run.status) ? run : undefined;
      }, `workflow run ${runId} to be ${statuses.join(" or ")}`);
    },
    async restart() {
      await runtime.stop();
      runtime = await start();
      return runtime;
    },
    async close() {
      runtime.abandon();
      net.uninstall();
      process.env = savedEnv;
      rmSync(root, { recursive: true, force: true });
    },
  };
  return harness;
}
