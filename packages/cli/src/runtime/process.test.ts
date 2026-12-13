/**
 * Durable jobs across real OS processes, all from the built CLI, with no
 * provider keys, no .env, and an empty config home. Each test has its own
 * state directory and kills every process it started.
 *
 * - Client independence: a job submitted by one process completes after
 *   that process exited, and a third process reads the receipt, the
 *   artifact (whose bytes hash to the reported sha256), and the event log.
 * - Single writer: a second `runtime start` on the same directory is
 *   refused; after SIGKILL of the first a new one starts and the earlier
 *   job is still there.
 * - Idempotency: the same key twice is one job.
 * - Legacy: `vibe status job` reads a `.vibeframe/jobs` record with no runtime.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");

const READY_TIMEOUT_MS = 15_000;
const JOB_TIMEOUT_MS = 15_000;
const POLL_MS = 100;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Artifact {
  hash: { algorithm: string; value: string };
  bytes: number;
  mimeType: string;
  path: string;
}

interface JobView {
  id: string;
  state: string;
  history: Array<{ from: string | null; to: string; reason?: string }>;
  artifacts: Artifact[];
  receipt: { status: string; operation: string; outputs: Array<{ path: string }> } | null;
}

interface EventView {
  seq: number;
  type: string;
  state?: string;
}

interface Runtime {
  child: ChildProcess;
  pid: number;
}

let root: string;
let cwd: string;
let stateDir: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  // The children resolve paths against the real cwd (/private/var on macOS).
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-runtime-process-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  const config = join(root, ".config");
  mkdirSync(cwd);
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
});

afterEach(async () => {
  await Promise.all([...children].map((child) => kill(child)));
  rmSync(root, { recursive: true, force: true });
});

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** SIGKILL a child and wait until it is gone. */
function kill(child: ChildProcess): Promise<void> {
  children.delete(child);
  if (exited(child)) return Promise.resolve();
  return new Promise((done) => {
    child.once("exit", () => done());
    child.kill("SIGKILL");
  });
}

/** Run the CLI once with --json and wait for it to exit. */
function run(args: string[]): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args, "--json"],
      { cwd, env, encoding: "utf-8", timeout: 30_000 },
      (_error, stdout, stderr) => {
        children.delete(child);
        resolveRun({ code: child.exitCode, stdout, stderr });
      },
    );
    children.add(child);
    child.stdin?.end();
  });
}

async function runData<T>(args: string[]): Promise<T> {
  const result = await run(args);
  if (result.code !== 0) throw new Error(`vibe ${args.join(" ")} exited ${result.code}: ${result.stderr}`);
  return (JSON.parse(result.stdout) as { data: T }).data;
}

/** Start `vibe runtime start` in the background and wait for its one ready line. */
function startRuntime(): Promise<Runtime> {
  const child = spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", stateDir, "--poll-interval", "50", "--json"], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error(`runtime start was not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const ready = JSON.parse(stdout.slice(0, newline)) as { command: string; data: { pid: number } };
        resolveStart({ child, pid: ready.data.pid });
      } catch (error) {
        reject(new Error(`runtime start printed a ready line that is not JSON: ${stdout} (${String(error)})`));
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`runtime start exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
    });
  });
}

/** Poll until `check` returns a value, or fail with `what` after the timeout; an error from `check` fails at once. */
async function waitFor<T>(what: string, check: () => Promise<T | undefined>, timeoutMs = JOB_TIMEOUT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

const IMAGE = { provider: "mock", prompt: "process test", width: 48, height: 24 };

async function submitImage(output: string, key?: string): Promise<{ job: JobView; replay: boolean }> {
  return runData<{ job: JobView; replay: boolean }>([
    "job",
    "submit",
    "image.generate",
    "--params",
    JSON.stringify({ ...IMAGE, output }),
    "--state-dir",
    stateDir,
    ...(key ? ["--idempotency-key", key] : []),
  ]);
}

async function inspect(id: string): Promise<JobView> {
  return (await runData<{ job: JobView }>(["job", "inspect", id, "--state-dir", stateDir])).job;
}

function waitForState(id: string, state: string): Promise<JobView> {
  return waitFor(`job ${id} to be ${state}`, async () => {
    const job = await inspect(id);
    if (job.state === "failed" && state !== "failed") throw new Error(`job ${id} failed: ${JSON.stringify(job)}`);
    return job.state === state ? job : undefined;
  });
}

async function listIds(): Promise<string[]> {
  return (await runData<{ jobs: Array<{ id: string }> }>(["job", "list", "--state-dir", stateDir])).jobs.map((job) => job.id);
}

describe("a job outlives the process that submitted it", () => {
  it("completes after the submitter exits, and a third process reads its receipt, artifact, and events", async () => {
    await startRuntime();

    const submitted = await submitImage("card.png");
    // The submitting process has exited by now: execFile resolved on its exit.
    expect(submitted.replay).toBe(false);
    const id = submitted.job.id;

    const job = await waitForState(id, "completed");
    expect(job.receipt).toMatchObject({ status: "completed", operation: "image.generate" });
    expect(job.artifacts).toHaveLength(1);
    const [artifact] = job.artifacts;
    expect(artifact.path).toBe(join(cwd, "card.png"));
    expect(artifact.hash.algorithm).toBe("sha256");
    expect(artifact.hash.value).toMatch(/^[0-9a-f]{64}$/);
    const bytes = readFileSync(artifact.path);
    expect(artifact.bytes).toBe(bytes.length);
    expect(artifact.bytes).toBe(statSync(artifact.path).size);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.hash.value);

    const all = await runData<{ jobId: string; events: EventView[] }>(["job", "events", id, "--state-dir", stateDir]);
    expect(all.jobId).toBe(id);
    const seqs = all.events.map((event) => event.seq);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    // Every state the history went through, in order, from submit to terminal.
    const states = all.events.filter((event) => event.type === "created" || event.type === "transition").map((event) => event.state);
    expect(states).toEqual(job.history.map((entry) => entry.to));
    expect(states.at(-1)).toBe("completed");

    const after = seqs[1];
    const later = await runData<{ events: EventView[] }>(["job", "events", id, "--after", String(after), "--state-dir", stateDir]);
    expect(later.events.length).toBeGreaterThan(0);
    expect(later.events.every((event) => event.seq > after)).toBe(true);
    expect(later.events).toEqual(all.events.filter((event) => event.seq > after));
  }, 60_000);
});

describe("one runtime per state directory", () => {
  it("refuses a second runtime, and after SIGKILL of the first a new one starts with the earlier job", async () => {
    const first = await startRuntime();
    const earlier = (await submitImage("earlier.png")).job.id;
    await waitForState(earlier, "completed");

    const second = await run(["runtime", "start", "--state-dir", stateDir]);
    expect(second.code).not.toBe(0);
    expect(second.stdout).toBe("");
    const error = JSON.parse(second.stderr) as { success: boolean; code: string; data?: { pid: number } };
    expect(error).toMatchObject({ success: false, code: "RUNTIME_ALREADY_RUNNING" });
    expect(error.data?.pid).toBe(first.pid);

    const status = await runData<{ running: boolean; pid: number }>(["runtime", "status", "--state-dir", stateDir]);
    expect(status).toMatchObject({ running: true, pid: first.pid });
    // The first runtime keeps working.
    const during = (await submitImage("during.png")).job.id;
    await waitForState(during, "completed");

    await kill(first.child);
    const third = await startRuntime();
    expect(third.pid).not.toBe(first.pid);
    const after = await runData<{ running: boolean; pid: number }>(["runtime", "status", "--state-dir", stateDir]);
    expect(after).toMatchObject({ running: true, pid: third.pid });
    expect((await listIds()).sort()).toEqual([earlier, during].sort());
  }, 60_000);
});

describe("idempotency across processes", () => {
  it("returns the same job for the same key and request, and lists one job", async () => {
    await startRuntime();
    const one = await submitImage("same.png", "key-1");
    const two = await submitImage("same.png", "key-1");
    expect(two.job.id).toBe(one.job.id);
    expect(one.replay).toBe(false);
    expect(two.replay).toBe(true);
    expect(await listIds()).toEqual([one.job.id]);
  }, 60_000);
});

describe("legacy job records", () => {
  it("vibe status job reads a schemaVersion 1 record with no runtime", async () => {
    const project = join(root, "proj");
    mkdirSync(join(project, ".vibeframe", "jobs"), { recursive: true });
    const id = "job_legacy_0001";
    const record = {
      schemaVersion: "1",
      id,
      jobType: "generate-video",
      status: "running",
      createdAt: "2026-10-04T08:51:40.113Z",
      updatedAt: "2026-10-04T08:51:40.113Z",
      projectDir: project,
      workingDirectory: project,
      command: "generate video --no-wait",
      provider: "runway",
      providerTaskId: "task-legacy-1",
      providerTaskType: "text2video",
      promptPreview: "A paper boat drifting on a calm pond",
      retryWith: [`vibe status job ${id} --project ${project} --json`],
    };
    writeFileSync(join(project, ".vibeframe", "jobs", `${id}.json`), `${JSON.stringify(record, null, 2)}\n`);

    const status = await runData<{ running: boolean }>(["runtime", "status", "--state-dir", stateDir]);
    expect(status.running).toBe(false);

    const result = await runData<Record<string, unknown>>(["status", "job", id, "--project", project, "--no-refresh"]);
    expect(result).toMatchObject({
      schemaVersion: "1",
      kind: "job",
      id,
      jobType: "generate-video",
      status: "running",
      provider: "runway",
      providerTaskId: "task-legacy-1",
    });
  }, 30_000);
});
