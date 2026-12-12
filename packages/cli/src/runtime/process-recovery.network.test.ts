/**
 * Recovery after a real SIGKILL of a runtime OS process.
 *
 * The runtime runs as `src/testing/runtime-fixture.ts`, a separate process
 * on the fake provider network whose simulated Runway logs every request
 * to a file (so the counts survive the kill) and holds video jobs running
 * until a gate file exists. Jobs are submitted through the built CLI, the
 * real client. With the video job waiting on the provider under a stored
 * external id, the runtime is killed with SIGKILL, a second one starts on
 * the same state directory, and the gate opens: both jobs are still
 * listed, the video job completes by polling with its stored handle (one
 * submit in total, at least one poll after the restart), and the local job
 * is completed or failed with a recorded reason.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Job } from "../jobs/store.js";
import type { SimulatedRequestLogEntry } from "../testing/fake-provider-network.js";
import { executeJobInspect, executeJobList } from "./executors.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const FIXTURE = resolve(here, "../testing/runtime-fixture.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const READY_TIMEOUT_MS = 20_000;
const JOB_TIMEOUT_MS = 15_000;
const POLL_MS = 50;

interface Fixture {
  child: ChildProcess;
  pid: number;
  recovery: { actions: unknown[]; resumed: string[] };
}

type LogLine = SimulatedRequestLogEntry | { marker: string; pid: number; at: string };

let root: string;
let cwd: string;
let stateDir: string;
let requestLog: string;
let gateFile: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-process-recovery-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  requestLog = join(root, "requests.jsonl");
  gateFile = join(root, "gate");
  const config = join(root, ".config");
  mkdirSync(cwd);
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config, VIBE_TAKES: "off" };
});

afterEach(async () => {
  await Promise.all([...children].map((child) => kill(child)));
  rmSync(root, { recursive: true, force: true });
});

/** SIGKILL a child and wait until it is gone. */
function kill(child: ChildProcess): Promise<void> {
  children.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((done) => {
    child.once("exit", () => done());
    child.kill("SIGKILL");
  });
}

/** Start the runtime fixture and wait for its one ready line. */
function startFixture(): Promise<Fixture> {
  const child = spawn(
    process.execPath,
    ["--import", TSX, FIXTURE, "--state-dir", stateDir, "--request-log", requestLog, "--gate-file", gateFile, "--poll-interval", "50"],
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
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const ready = JSON.parse(stdout.slice(0, newline)) as { pid: number; recovery: Fixture["recovery"] };
        resolveStart({ child, pid: ready.pid, recovery: ready.recovery });
      } catch (error) {
        reject(new Error(`the runtime fixture printed a ready line that is not JSON: ${stdout} (${String(error)})`));
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`the runtime fixture exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
    });
  });
}

/** Submit through the built CLI, the real client, and return the job id. */
function submit(operation: string, params: Record<string, unknown>): Promise<string> {
  return new Promise((resolveSubmit, reject) => {
    const child = execFile(
      process.execPath,
      [CLI, "job", "submit", operation, "--params", JSON.stringify(params), "--state-dir", stateDir, "--json"],
      { cwd, env, encoding: "utf-8", timeout: 30_000 },
      (_error, stdout, stderr) => {
        children.delete(child);
        if (child.exitCode !== 0) {
          reject(new Error(`job submit ${operation} exited ${child.exitCode}: ${stderr}`));
          return;
        }
        resolveSubmit((JSON.parse(stdout) as { data: { job: { id: string } } }).data.job.id);
      },
    );
    children.add(child);
    child.stdin?.end();
  });
}

/** Read a job from the store, read-only, as `vibe job inspect` does. */
async function read(id: string): Promise<Job> {
  const result = await executeJobInspect({ stateDir, id });
  if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  return result.job;
}

/** Poll the store until `check` accepts the job, or fail after the timeout. */
async function waitForJob(id: string, what: string, check: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  for (;;) {
    const job = await read(id);
    if (check(job)) return job;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${JOB_TIMEOUT_MS} ms waiting for job ${id} to be ${what}; it is ${job.state}`);
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

function logLines(): LogLine[] {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, "utf-8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as LogLine);
}

const isRequest = (line: LogLine): line is SimulatedRequestLogEntry => !("marker" in line);

describe("SIGKILL of a runtime process", () => {
  it("loses no job, never resubmits, and completes the waiting video job by polling after the restart", async () => {
    const first = await startFixture();
    const videoId = await submit("video.generate", { provider: "runway", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" });
    const imageId = await submit("image.generate", { provider: "mock", prompt: "card", width: 32, height: 18, output: "card.png" });

    const waiting = await waitForJob(videoId, "waiting_external with an external id", (job) => job.state === "waiting_external" && Boolean(job.external?.id));
    const externalId = waiting.external!.id;
    expect(externalId).toMatch(/^sim-runway-/);

    await kill(first.child);
    expect(first.child.signalCode).toBe("SIGKILL");

    const second = await startFixture();
    expect(second.pid).not.toBe(first.pid);
    expect(second.recovery.resumed).toContain(videoId);

    const listed = await executeJobList({ stateDir });
    if (!listed.success) throw new Error(listed.failure.error);
    expect(listed.jobs.map((job) => job.id).sort()).toEqual([videoId, imageId].sort());

    writeFileSync(gateFile, "open\n");
    const video = await waitForJob(videoId, "completed", (job) => job.state === "completed" || job.state === "failed");
    expect(video.state).toBe("completed");
    expect(video.external?.id).toBe(externalId);
    expect(video.history.filter((entry) => entry.to === "submitting")).toHaveLength(1);
    expect(video.artifacts).toHaveLength(1);
    const delivered = readFileSync(join(cwd, "clip.mp4"));
    expect(createHash("sha256").update(delivered).digest("hex")).toBe(video.artifacts[0].hash.value);

    const local = await read(imageId);
    expect(["completed", "failed"]).toContain(local.state);
    if (local.state === "failed") {
      expect(local.error?.code).toBeTruthy();
      expect(local.history.at(-1)?.reason).toBeTruthy();
    } else {
      expect(local.receipt?.status).toBe("completed");
    }

    const lines = logLines();
    const restart = lines.findIndex((line) => "marker" in line && line.pid === second.pid);
    expect(restart).toBeGreaterThan(0);
    const requests = lines.filter(isRequest);
    expect(requests.filter((entry) => entry.kind === "submit")).toHaveLength(1);
    const pollsAfterRestart = lines.slice(restart + 1).filter(isRequest).filter((entry) => entry.kind === "poll" && entry.jobId === externalId);
    expect(pollsAfterRestart.length).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
