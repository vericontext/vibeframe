/**
 * The shared budget survives a runtime restart, with a real runtime OS
 * process (`src/testing/runtime-fixture.ts` on the fake provider network,
 * holding simulated video jobs until a gate file exists). With one paid job
 * settled and one holding its reservation, the budget figures (limit,
 * reserved, settled, remaining) read the same while the runtime runs,
 * after a graceful stop, after a start on the same state directory, and
 * after a SIGKILL and another start: every reservation comes back from the
 * journal untouched.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Job } from "../jobs/store.js";
import type { BudgetSnapshot } from "../policy/accounting.js";
import { executeBudgetShow, executeJobInspect, executeJobSubmit } from "./executors.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(here, "../testing/runtime-fixture.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const READY_TIMEOUT_MS = 20_000;
const JOB_TIMEOUT_MS = 15_000;
const POLL_MS = 50;

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

let root: string;
let cwd: string;
let stateDir: string;
let gateFile: string;
let policyFile: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-budget-restart-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  gateFile = join(root, "gate");
  policyFile = join(root, "policy.json");
  const config = join(root, ".config");
  mkdirSync(cwd);
  mkdirSync(config);
  writeFileSync(policyFile, JSON.stringify({ maxSpendUsd: "10.00" }));
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config, VIBE_TAKES: "off" };
});

afterEach(async () => {
  await Promise.all([...children].map((child) => stop(child, "SIGKILL")));
  rmSync(root, { recursive: true, force: true });
});

/** Signal a child and wait until it is gone. */
function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => {
    child.once("exit", () => done());
    child.kill(signal);
  });
}

/** Start the runtime fixture and wait for its one ready line. */
function startFixture(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ["--import", TSX, FIXTURE, "--state-dir", stateDir, "--gate-file", gateFile, "--poll-interval", "50", "--policy-file", policyFile],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error(`the runtime fixture was not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (!stdout.includes("\n")) return;
      clearTimeout(timer);
      resolveStart(child);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the runtime fixture exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
    });
  });
}

/** Submit through the client executor to the fixture process. */
async function submit(prompt: string): Promise<string> {
  const submitted = await executeJobSubmit({ stateDir, operation: "video.generate", params: { ...GROK, prompt }, cwd, via: "cli" });
  if (!submitted.success) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
  return submitted.job.id;
}

async function waitForJob(id: string, what: string, check: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  for (;;) {
    const read = await executeJobInspect({ stateDir, id });
    if (!read.success) throw new Error(read.error);
    if (check(read.job)) return read.job;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for job ${id} to be ${what}; it is ${read.job.state}`);
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

async function budget(): Promise<BudgetSnapshot> {
  const shown = await executeBudgetShow({ stateDir });
  if (!shown.success) throw new Error(shown.error);
  return shown.budget;
}

describe("AC-8: the budget across a runtime restart", () => {
  it("reads the same reserved, settled and remaining figures after a stop and a start on the same state directory", async () => {
    let runtime = await startFixture();

    // One job runs to completion and settles at its reported charge.
    const settledId = await submit("a settled boat");
    await waitForJob(settledId, "waiting_external", (job) => job.state === "waiting_external");
    writeFileSync(gateFile, "open\n");
    const settled = await waitForJob(settledId, "completed", (job) => job.state === "completed" || job.state === "failed");
    expect(settled.state).toBe("completed");
    expect(settled.reservation?.state).toBe("confirmed");
    rmSync(gateFile);

    // Another holds its reservation, waiting on the provider.
    const heldId = await submit("a held boat");
    const held = await waitForJob(heldId, "waiting_external", (job) => job.state === "waiting_external");
    expect(held.reservation?.state).toBe("reserved");

    const before = await budget();
    expect(before.limit).toBe("10.00");
    expect(before.reserved).toBe(held.reservation?.usd);
    expect(before.settled).not.toBe("0.00");

    await stop(runtime, "SIGTERM");
    expect(await budget()).toEqual(before);

    runtime = await startFixture();
    expect(await budget()).toEqual(before);
    expect((await waitForJob(heldId, "still waiting", () => true)).state).toBe("waiting_external");

    await stop(runtime, "SIGKILL");
    await startFixture();
    expect(await budget()).toEqual(before);
    const after = await waitForJob(heldId, "still waiting", () => true);
    expect(after.reservation).toEqual(held.reservation);
  }, 60_000);
});
