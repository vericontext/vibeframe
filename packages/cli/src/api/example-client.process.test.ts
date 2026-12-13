/**
 * The Eikonexus integration example (`examples/eikonexus-integration/`)
 * against a runtime it shares nothing with but HTTP.
 *
 * The runtime is `src/testing/runtime-fixture.ts` as its own OS process:
 * its own temp root, state directory and working directory, no
 * `--api-allow-root`, a policy whose approval threshold makes every
 * simulated video job wait for approval, a gate file that holds those jobs
 * running until it exists, and its two tokens from the environment. The
 * client runs as separate OS processes from a copy of the example placed
 * in another temp root outside the repository, each with a fresh empty
 * working directory, and is given only the URL, the tokens and a
 * correlation id.
 *
 * - The full flow (`run`) exits 0 and reports every step; the approved job
 *   was approved over HTTP, the second one is cancelled, and the file it
 *   downloaded hashes to the receipt's output. A wrong token exits non-zero
 *   with `RUNTIME_UNAUTHORIZED`.
 * - `leave` exits while its job is held running; once the gate opens a
 *   fresh `collect` process finds the job by correlation id alone and gets
 *   the artifact and the receipt.
 * - No request names a client directory, the client's directory holds the
 *   download, and the runtime's root holds no client file.
 * - The example imports only Node built-ins and its own files.
 *
 * Waits are on the ready line, on job state read over the API and on the
 * gate file; every child is killed in `afterEach` and every temp root removed.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { Receipt } from "../execution/contract.js";
import type { Job } from "../jobs/store.js";
import { isInside } from "../utils/path-confine.js";
import { send } from "../testing/api-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../../../..");
const EXAMPLE = join(REPO, "examples", "eikonexus-integration");
const FIXTURE = resolve(here, "../testing/runtime-fixture.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const API_TOKEN = "example-api-token-0123456789abcdef";
const APPROVAL_TOKEN = "example-approval-token-0123456789abcdef";
const READY_TIMEOUT_MS = 20_000;
const STATE_TIMEOUT_MS = 15_000;
const CLIENT_TIMEOUT_MS = 45_000;
const TEST_TIMEOUT_MS = 120_000;
const POLL_MS = 50;

interface Exited {
  code: number | null;
  stdout: string;
  stderr: string;
}

const children = new Set<ChildProcess>();
const roots: string[] = [];
let runtimeRoot: string;
let stateDir: string;
let gateFile: string;
let clientRoot: string;
let exampleCopy: string;
let apiUrl: string;

beforeEach(() => {
  runtimeRoot = realpathSync(mkdtempSync(join(tmpdir(), "vibe-example-runtime-")));
  clientRoot = realpathSync(mkdtempSync(join(tmpdir(), "vibe-example-client-")));
  roots.push(runtimeRoot, clientRoot);
  stateDir = join(runtimeRoot, "state");
  gateFile = join(runtimeRoot, "gate");
  mkdirSync(join(runtimeRoot, "cwd"));
  mkdirSync(join(runtimeRoot, ".config"));
  writeFileSync(join(runtimeRoot, "policy.json"), JSON.stringify({ maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" }));
  exampleCopy = join(clientRoot, "example");
  cpSync(EXAMPLE, exampleCopy, { recursive: true });
});

afterEach(async () => {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((done) => {
          children.delete(child);
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGKILL");
        }),
    ),
  );
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function track(child: ChildProcess): ChildProcess {
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

/** Start the runtime fixture in its own root and wait for its ready line. */
function startRuntime(): Promise<void> {
  const child = track(
    spawn(
      process.execPath,
      ["--import", TSX, FIXTURE, "--state-dir", stateDir, "--policy-file", join(runtimeRoot, "policy.json"), "--gate-file", gateFile, "--poll-interval", String(POLL_MS)],
      {
        cwd: join(runtimeRoot, "cwd"),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: runtimeRoot,
          VIBE_NO_DOTENV: "1",
          VIBEFRAME_CONFIG_HOME: join(runtimeRoot, ".config"),
          VIBE_TAKES: "off",
          VIBEFRAME_API_TOKEN: API_TOKEN,
          VIBEFRAME_API_APPROVAL_TOKEN: APPROVAL_TOKEN,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  );
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((ready, reject) => {
    const timer = setTimeout(() => reject(new Error(`the runtime fixture was not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    const onExit = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      reject(new Error(`the runtime fixture exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
    };
    child.once("exit", onExit);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      child.off("exit", onExit);
      try {
        const line = JSON.parse(stdout.slice(0, newline)) as { apiUrl: string; apiToken: string };
        if (line.apiToken !== API_TOKEN) throw new Error("the runtime did not take its API token from the environment");
        if (stdout.includes(APPROVAL_TOKEN)) throw new Error("the ready line carries the approval token");
        apiUrl = line.apiUrl;
        ready();
      } catch (error) {
        reject(new Error(`the runtime fixture printed an unusable ready line: ${stdout} (${String(error)})`));
      }
    });
  });
}

/** A fresh, empty working directory for one client process. */
function clientCwd(name: string): string {
  const dir = join(clientRoot, name);
  mkdirSync(dir);
  return dir;
}

/** Run the copied example client to its end in `cwd` with only `env` (plus PATH and HOME). */
function runClient(args: string[], cwd: string, env: Record<string, string> = {}): Promise<Exited> {
  return new Promise((done) => {
    const child = track(
      spawn(process.execPath, [join(exampleCopy, "client.mjs"), ...args], {
        cwd,
        env: { PATH: process.env.PATH ?? "", HOME: clientRoot, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), CLIENT_TIMEOUT_MS);
    child.once("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}

/** The step names a client printed (`<step>: ...`), in order. */
const stepsOf = (stdout: string) => stdout.split("\n").filter(Boolean).map((line) => line.slice(0, line.indexOf(":")));
/** The text after `<step>: ` of the first line of that step. */
function lineOf(stdout: string, step: string): string {
  const line = stdout.split("\n").find((l) => l.startsWith(`${step}: `));
  if (line === undefined) throw new Error(`no "${step}" line in:\n${stdout}`);
  return line.slice(step.length + 2);
}

async function api<T>(path: string): Promise<T> {
  const response = await send(apiUrl, "GET", path, { defaultToken: API_TOKEN });
  if (response.status !== 200 || !response.json) throw new Error(`GET ${path}: ${response.status} ${response.text}`);
  return response.json as T;
}

const jobsByCorrelation = async (id: string) => (await api<{ jobs: Job[] }>(`/v1/jobs?correlationId=${encodeURIComponent(id)}`)).jobs;

/** Read the job over the API until `ready` holds for it. */
async function waitForJob(id: string, ready: (job: Job) => boolean): Promise<Job> {
  const deadline = Date.now() + STATE_TIMEOUT_MS;
  for (;;) {
    const { job } = await api<{ job: Job }>(`/v1/jobs/${id}`);
    if (ready(job)) return job;
    if (Date.now() > deadline) throw new Error(`job ${id} is still ${job.state} after ${STATE_TIMEOUT_MS} ms`);
    await new Promise((tick) => setTimeout(tick, POLL_MS));
  }
}

const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Every path (files and directories) under `dir`. */
function pathsUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...pathsUnder(path)] : [path];
  });
}

/** A job's request names only runtime paths: its cwd and every string param stay out of the client's root. */
function expectNoClientPath(job: Job): void {
  const text = JSON.stringify(job.request);
  expect(text).not.toContain(clientRoot);
  expect(isInside(job.request.cwd, stateDir), job.request.cwd).toBe(true);
  for (const value of Object.values(job.request.params)) {
    if (typeof value === "string" && value.startsWith("/")) expect(isInside(value, stateDir), value).toBe(true);
  }
}

/** The runtime's root holds no file the client wrote or carries. */
function expectNoClientFileInRuntime(clientNames: string[]): void {
  const names = new Set([...clientNames, ...readdirSync(exampleCopy)]);
  for (const path of pathsUnder(runtimeRoot)) {
    expect(names.has(path.slice(path.lastIndexOf("/") + 1)), path).toBe(false);
  }
}

describe("examples/eikonexus-integration", () => {
  it("runs from a copy outside the repository, in roots of its own", () => {
    expect(isInside(exampleCopy, REPO)).toBe(false);
    expect(isInside(runtimeRoot, clientRoot) || isInside(clientRoot, runtimeRoot)).toBe(false);
    expect(readdirSync(exampleCopy).sort()).toEqual(readdirSync(EXAMPLE).sort());
  });

  it("runs the whole flow against a separate runtime: discover, estimate, upload, submit, follow, approve, cancel, download, receipt, correlate", async () => {
    writeFileSync(gateFile, "open\n");
    await startRuntime();
    const health = await api<{ runtimeId: string }>("/v1/health");
    const correlationId = "corr example run/1 ü";
    const cwd = clientCwd("run");

    const run = await runClient(["run", "--approval-token", APPROVAL_TOKEN, "--correlation-id", correlationId], cwd, {
      VIBEFRAME_RUNTIME_URL: apiUrl,
      VIBEFRAME_RUNTIME_TOKEN: API_TOKEN,
    });
    expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stderr).toBe("");
    const steps = stepsOf(run.stdout);
    for (const step of ["health", "capabilities", "estimate", "upload", "submit", "approve", "resume", "follow", "submit-second", "cancel", "cancelled", "receipt", "download", "correlate", "done"]) {
      expect(steps, run.stdout).toContain(step);
    }
    expect(steps.indexOf("approve")).toBeLessThan(steps.indexOf("resume"));
    expect(lineOf(run.stdout, "health")).toContain(health.runtimeId);

    // Both jobs are listed by the correlation id; one completed after an HTTP approval, one cancelled.
    const jobs = await jobsByCorrelation(correlationId);
    expect(jobs).toHaveLength(2);
    const [approved, cancelled] = jobs;
    expect(approved.state).toBe("completed");
    expect(approved.policy?.approvedBy?.via).toBe("http");
    expect(approved.caller?.correlationId).toBe(correlationId);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.caller?.correlationId).toBe(correlationId);

    // The download is in the client's own directory and hashes to the receipt's output.
    const { receipt } = await api<{ receipt: Receipt }>(`/v1/jobs/${approved.id}/receipt`);
    expect(receipt.caller?.correlationId).toBe(correlationId);
    expect(receipt.runtime?.id).toBe(health.runtimeId);
    const download = `${approved.id}.mp4`;
    expect(readdirSync(cwd)).toEqual([download]);
    expect(sha256Of(join(cwd, download))).toBe(receipt.outputs[0].hash.value);
    expect(lineOf(run.stdout, "download")).toContain(receipt.outputs[0].hash.value);

    // The input reached the runtime by upload only, and nothing names a client path.
    expect(isInside(String(approved.request.params.image), join(stateDir, "artifacts"))).toBe(true);
    for (const job of jobs) expectNoClientPath(job);
    expectNoClientFileInRuntime([download]);

    // A wrong token: the first request is refused, the client exits non-zero naming the code, and writes nothing.
    const wrongCwd = clientCwd("wrong-token");
    const wrong = await runClient(["run", "--url", apiUrl, "--token", "wrong-token-0123456789abcdef", "--approval-token", APPROVAL_TOKEN], wrongCwd);
    expect(wrong.code).not.toBe(0);
    expect(wrong.stderr).toMatch(/^RUNTIME_UNAUTHORIZED: /);
    expect(readdirSync(wrongCwd)).toEqual([]);
    expect(await jobsByCorrelation(correlationId)).toHaveLength(2);
  }, TEST_TIMEOUT_MS);

  it("keeps a job running after its client leaves, and a fresh client collects it by correlation id alone", async () => {
    await startRuntime();
    const correlationId = "corr-leave-collect-7";
    const leaveCwd = clientCwd("leave");

    const left = await runClient(["leave", "--url", apiUrl, "--token", API_TOKEN, "--approval-token", APPROVAL_TOKEN, "--correlation-id", correlationId], leaveCwd);
    expect(left.code, `${left.stdout}\n${left.stderr}`).toBe(0);
    const id = lineOf(left.stdout, "job");
    expect(stepsOf(left.stdout)).toEqual(["health", "capabilities", "upload", "submit", "approve", "job", "leave"]);

    // The client is gone and the job goes on: held at the provider until the gate opens.
    expect(existsSync(gateFile)).toBe(false);
    const running = await waitForJob(id, (job) => job.state === "waiting_external");
    expect(running.policy?.approvedBy?.via).toBe("http");
    expect(readdirSync(leaveCwd)).toEqual([]);

    writeFileSync(gateFile, "open\n");
    const collectCwd = clientCwd("collect");
    const collected = await runClient(["collect"], collectCwd, {
      VIBEFRAME_RUNTIME_URL: apiUrl,
      VIBEFRAME_RUNTIME_TOKEN: API_TOKEN,
      VIBEFRAME_CORRELATION_ID: correlationId,
    });
    expect(collected.code, `${collected.stdout}\n${collected.stderr}`).toBe(0);
    expect(lineOf(collected.stdout, "found")).toContain(id);

    const receipt = JSON.parse(lineOf(collected.stdout, "receipt-json")) as Receipt;
    expect(receipt.jobId).toBe(id);
    expect(receipt.status).toBe("completed");
    expect(receipt.caller?.correlationId).toBe(correlationId);
    const job = await waitForJob(id, (j) => j.state === "completed");
    const hash = job.artifacts[0].hash.value;
    expect(receipt.outputs[0].hash.value).toBe(hash);
    const download = `${id}.mp4`;
    expect(readdirSync(collectCwd)).toEqual([download]);
    expect(sha256Of(join(collectCwd, download))).toBe(hash);

    expectNoClientPath(job);
    expectNoClientFileInRuntime([download]);
  }, TEST_TIMEOUT_MS);

  it.skipIf(!ffmpegToolsAvailable())(
    "runs the whole flow on the free mock provider: no output on the runtime's host, and a running job that cannot be cancelled is reported, not failed",
    async () => {
      await startRuntime();
      const cwd = clientCwd("mock");
      const run = await runClient(["run", "--provider", "mock", "--correlation-id", "corr-mock"], cwd, {
        VIBEFRAME_RUNTIME_URL: apiUrl,
        VIBEFRAME_RUNTIME_TOKEN: API_TOKEN,
      });
      expect(run.code, `${run.stdout}\n${run.stderr}`).toBe(0);
      const steps = stepsOf(run.stdout);
      for (const step of ["upload", "submit", "follow", "submit-second", "cancel", "receipt", "download", "correlate", "done"]) {
        expect(steps, run.stdout).toContain(step);
      }
      // The mock provider starts at once on the runtime's machine, so the second job is not cancellable.
      expect(steps, run.stdout).toContain("not-cancelled");
      const jobs = await jobsByCorrelation("corr-mock");
      expect(jobs.map((job) => job.state).sort()).toEqual(["completed", "completed"]);
      // The videos are kept only in the artifact store: no workspace on the runtime's host holds a file.
      const workspaces = join(stateDir, "workspaces");
      const files = existsSync(workspaces) ? readdirSync(workspaces, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : [];
      expect(files).toEqual([]);
      // The downloaded output is the one the receipt names.
      const [job] = jobs.filter((candidate) => candidate.receipt?.caller?.externalProjectRef !== undefined && !candidate.receipt.caller.externalProjectRef.endsWith("/discarded"));
      const downloaded = readdirSync(cwd).filter((name) => name.endsWith(".mp4"));
      expect(downloaded).toHaveLength(1);
      expect(sha256Of(join(cwd, downloaded[0]))).toBe(job.receipt!.outputs[0].hash.value);
    },
    TEST_TIMEOUT_MS,
  );

  it("imports only Node built-ins and its own files, and has no dependency to install", () => {
    const files = readdirSync(EXAMPLE);
    expect(files.filter((name) => name.endsWith(".mjs")).length).toBeGreaterThan(0);
    const scanned: string[] = [];
    for (const name of files) {
      const text = readFileSync(join(EXAMPLE, name), "utf-8");
      if (name === "package.json") {
        const manifest = JSON.parse(text) as Record<string, unknown>;
        for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) expect(manifest[field], field).toBeUndefined();
      }
      if (!/\.(mjs|cjs|js)$/.test(name)) continue;
      const specifiers = [
        ...text.matchAll(/\b(?:import|export)\s[^'"]*?\bfrom\s*["']([^"']+)["']/g),
        ...text.matchAll(/\bimport\s*["']([^"']+)["']/g),
        ...text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
        ...text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g),
      ].map((match) => match[1]);
      scanned.push(...specifiers);
      for (const specifier of specifiers) {
        if (specifier.startsWith("node:")) continue;
        expect(specifier, `${name} imports ${specifier}`).toMatch(/^\.\/[^/]+$/);
        const target = resolve(EXAMPLE, specifier);
        expect(relative(EXAMPLE, target).includes("/"), specifier).toBe(false);
        expect(existsSync(target), specifier).toBe(true);
      }
      expect(text, `${name} reads nothing under packages/`).not.toMatch(/packages\//);
    }
    expect(scanned).toContain("./api.mjs");
    expect(scanned).toContain("node:crypto");
  });
});
