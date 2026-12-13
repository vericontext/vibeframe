/**
 * `vibe job` against a runtime by URL, from the built CLI as separate OS
 * processes. A runtime runs on state directory A; the calling processes
 * have `VIBEFRAME_RUNTIME_DIR` set to a different, empty directory B and
 * run from a third directory, so they can reach A only over HTTP.
 * `submit --wait`, `inspect`, `list`, `events`, `cancel` and `retry` with
 * `--runtime-url`/`--runtime-token` (and once with the environment
 * variables instead) answer with the same JSON envelope keys as the local
 * path against A, plus `runtimeUrl`; the jobs land in A and B stays empty.
 * A wrong token exits non-zero with RUNTIME_UNAUTHORIZED, and the URL
 * option is in `vibe schema job.submit`. `$VIBEFRAME_RUNTIME_TOKEN` goes
 * only to `$VIBEFRAME_RUNTIME_URL`: a URL given with `--runtime-url`
 * receives a token only from `--runtime-token`.
 *
 * The second job is a Grok video under a policy approval threshold, so it
 * waits for approval and nothing is ever sent to a provider: it is
 * cancelled, then retried back into waiting_approval.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { Job, JobEvent } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { readStore } from "../runtime/executors.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const READY_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 90_000;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Envelope<T = Record<string, unknown>> {
  command: string;
  data: T & { runtimeUrl?: string; stateDir: string };
}

let root: string;
let stateA: string;
let stateB: string;
let elsewhere: string;
let localCwd: string;
let baseEnv: NodeJS.ProcessEnv;
let runtime: ChildProcess | undefined;
let url: string;
let token: string;

const mockParams = (output: string) => JSON.stringify({ provider: "mock", prompt: "remote job", width: 16, height: 8, output });
const grokParams = JSON.stringify({ provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" });

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-cli-remote-")));
  stateA = join(root, "state-a");
  stateB = join(root, "state-b");
  elsewhere = join(root, "elsewhere");
  localCwd = join(root, "local");
  const config = join(root, ".config");
  for (const dir of [stateB, elsewhere, localCwd, config]) mkdirSync(dir);
  mkdirSync(stateA, { mode: 0o700 });
  const written = writePolicy(stateA, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
  if (!written.ok) throw new Error(written.failure.error);
  baseEnv = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };

  const child = spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", stateA, "--show-api-token", "--json"], {
    cwd: root,
    // A fake key: the Grok job waits for approval and is never sent.
    env: { ...baseEnv, XAI_API_KEY: "fake-xai-key-for-cli-remote" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  runtime = child;
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const ready = await new Promise<{ apiUrl: string; apiToken: string }>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      resolveReady((JSON.parse(stdout.slice(0, newline)) as { data: { apiUrl: string; apiToken: string } }).data);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runtime start exited (${code}) before it was ready; stderr: ${stderr}`));
    });
  });
  url = ready.apiUrl;
  token = ready.apiToken;
}, READY_TIMEOUT_MS + 5_000);

afterAll(async () => {
  const child = runtime;
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((done) => {
      child.once("exit", () => done());
      child.kill("SIGTERM");
    });
  }
  rmSync(root, { recursive: true, force: true });
});

/** The CLI from a process whose default state directory is B (remote) or A (local), with --json. */
function run(where: "remote" | "local", args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  const env = { ...baseEnv, VIBEFRAME_RUNTIME_DIR: where === "remote" ? stateB : stateA, ...extraEnv };
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args, "--json"],
      { cwd: where === "remote" ? elsewhere : localCwd, env, encoding: "utf-8", timeout: 60_000 },
      (_error, stdout, stderr) => resolveRun({ code: child.exitCode, stdout, stderr }),
    );
  });
}

const byUrl = () => ["--runtime-url", url, "--runtime-token", token];

function parse<T>(result: Run): Envelope<T> {
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Envelope<T>;
}

/** The envelope's keys and its data's keys (without `runtimeUrl`), sorted. */
function shapeOf(envelope: Envelope): { envelope: string[]; data: string[] } {
  return {
    envelope: Object.keys(envelope).sort(),
    data: Object.keys(envelope.data)
      .filter((key) => key !== "runtimeUrl")
      .sort(),
  };
}

/** Assert a remote envelope has the local one's shape, reports A as its state directory, and names the URL. */
function expectSameShape(remote: Envelope, local: Envelope): void {
  expect(shapeOf(remote)).toEqual(shapeOf(local));
  expect(local.data.runtimeUrl).toBeUndefined();
  expect(remote.data.runtimeUrl).toBe(url);
  expect(remote.data.stateDir).toBe(stateA);
  expect(local.data.stateDir).toBe(stateA);
  expect(remote.command).toBe(local.command);
}

describe("vibe job with --runtime-url", () => {
  it(
    "runs submit --wait, inspect, list, events, cancel and retry over HTTP with the local path's JSON keys; the jobs are in A and B stays empty",
    async () => {
      // submit --wait
      const remoteSubmit = parse<{ job: Job; replay: boolean }>(
        await run("remote", ["job", "submit", "image.generate", "--params", mockParams("remote.png"), "--idempotency-key", "cli-remote-1", "--wait", ...byUrl()]),
      );
      const localSubmit = parse<{ job: Job; replay: boolean }>(await run("local", ["job", "submit", "image.generate", "--params", mockParams("local.png"), "--wait"]));
      expectSameShape(remoteSubmit, localSubmit);
      const remoteJob = remoteSubmit.data.job;
      expect(remoteJob.state).toBe("completed");
      expect(remoteJob.request.via).toBe("http");
      expect(Object.keys(remoteJob).sort()).toEqual(Object.keys(localSubmit.data.job).sort());
      // A relative output landed in the runtime's job workspace under A, not in the caller's directory.
      expect(remoteJob.artifacts[0].path.startsWith(join(stateA, "workspaces"))).toBe(true);
      expect(readdirSync(elsewhere)).toEqual([]);

      // inspect
      const remoteInspect = parse<{ job: Job; runtimeRunning: boolean }>(await run("remote", ["job", "inspect", remoteJob.id, ...byUrl()]));
      const localInspect = parse<{ job: Job; runtimeRunning: boolean }>(await run("local", ["job", "inspect", remoteJob.id]));
      expectSameShape(remoteInspect, localInspect);
      expect(remoteInspect.data.runtimeRunning).toBe(true);
      expect(remoteInspect.data.job).toEqual(localInspect.data.job);

      // list
      const remoteList = parse<{ jobs: Job[]; counts: Record<string, number> }>(await run("remote", ["job", "list", ...byUrl()]));
      const localList = parse<{ jobs: Job[]; counts: Record<string, number> }>(await run("local", ["job", "list"]));
      expectSameShape(remoteList, localList);
      expect(remoteList.data.jobs.map((job) => job.id)).toEqual(localList.data.jobs.map((job) => job.id));
      expect(remoteList.data.counts).toEqual(localList.data.counts);

      // events, all and after the first
      const remoteEvents = parse<{ jobId: string; events: JobEvent[] }>(await run("remote", ["job", "events", remoteJob.id, ...byUrl()]));
      const localEvents = parse<{ jobId: string; events: JobEvent[] }>(await run("local", ["job", "events", remoteJob.id]));
      expectSameShape(remoteEvents, localEvents);
      expect(remoteEvents.data.events).toEqual(localEvents.data.events);
      const first = remoteEvents.data.events[0].seq;
      const later = parse<{ events: JobEvent[] }>(await run("remote", ["job", "events", remoteJob.id, "--after", String(first), ...byUrl()]));
      expect(later.data.events).toEqual(localEvents.data.events.slice(1));

      // cancel a second job (it waits for approval), then retry it
      const remoteWaiting = parse<{ job: Job }>(await run("remote", ["job", "submit", "video.generate", "--params", grokParams, ...byUrl()]));
      expect(remoteWaiting.data.job.state).toBe("waiting_approval");
      const localWaiting = parse<{ job: Job }>(await run("local", ["job", "submit", "video.generate", "--params", grokParams]));
      expect(localWaiting.data.job.state).toBe("waiting_approval");

      const remoteCancel = parse<{ job: Job }>(await run("remote", ["job", "cancel", remoteWaiting.data.job.id, ...byUrl()]));
      const localCancel = parse<{ job: Job }>(await run("local", ["job", "cancel", localWaiting.data.job.id]));
      expectSameShape(remoteCancel, localCancel);
      expect(remoteCancel.data.job.state).toBe("cancelled");

      const remoteRetry = parse<{ job: Job }>(await run("remote", ["job", "retry", remoteWaiting.data.job.id, ...byUrl()]));
      const localRetry = parse<{ job: Job }>(await run("local", ["job", "retry", localWaiting.data.job.id]));
      expectSameShape(remoteRetry, localRetry);
      expect(remoteRetry.data.job.state).toBe("waiting_approval");
      expect(remoteRetry.data.job.attempts).toBe(localRetry.data.job.attempts);

      // The environment variables instead of the flags.
      const fromEnv = parse<{ job: Job }>(await run("remote", ["job", "inspect", remoteJob.id], { VIBEFRAME_RUNTIME_URL: url, VIBEFRAME_RUNTIME_TOKEN: token }));
      expectSameShape(fromEnv, localInspect);
      expect(fromEnv.data.job.id).toBe(remoteJob.id);
      const listFromEnv = parse<{ jobs: Job[] }>(await run("remote", ["job", "list"], { VIBEFRAME_RUNTIME_URL: url, VIBEFRAME_RUNTIME_TOKEN: token }));
      expect(listFromEnv.data.jobs).toHaveLength(4);

      // Every job is in A; B was never written.
      const inA = readStore(stateA, (store) => store.listJobs().map((job) => job.id));
      expect(inA).toEqual(expect.arrayContaining([remoteJob.id, localSubmit.data.job.id, remoteWaiting.data.job.id, localWaiting.data.job.id]));
      expect(inA).toHaveLength(4);
      expect(readdirSync(stateB)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "exits non-zero with RUNTIME_UNAUTHORIZED on stderr for a wrong token, and submits nothing",
    async () => {
      const before = readStore(stateA, (store) => store.listJobs().length);
      const submitted = await run("remote", ["job", "submit", "image.generate", "--params", mockParams("nope.png"), "--runtime-url", url, "--runtime-token", "wrong-token-0123456789abcdef"]);
      expect(submitted.code).not.toBe(0);
      expect(submitted.stdout).toBe("");
      expect(JSON.parse(submitted.stderr)).toMatchObject({ code: "RUNTIME_UNAUTHORIZED" });
      expect(submitted.stderr).not.toContain(token);

      const listed = await run("remote", ["job", "list"], { VIBEFRAME_RUNTIME_URL: url, VIBEFRAME_RUNTIME_TOKEN: "wrong-token-0123456789abcdef" });
      expect(listed.code).not.toBe(0);
      expect(JSON.parse(listed.stderr)).toMatchObject({ code: "RUNTIME_UNAUTHORIZED" });

      expect(readStore(stateA, (store) => store.listJobs().length)).toBe(before);
      expect(readdirSync(stateB)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "sends $VIBEFRAME_RUNTIME_TOKEN only to $VIBEFRAME_RUNTIME_URL: a URL from --runtime-url gets no token unless --runtime-token gives one",
    async () => {
      // A recorder stands in for any other host a --runtime-url might name.
      const seen: Array<string | undefined> = [];
      const recorder = createServer((req, res) => {
        seen.push(req.headers.authorization);
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ schemaVersion: "1", error: { code: "RUNTIME_UNAUTHORIZED", message: "refused", retryable: false, exitCode: 1 } }));
      });
      await new Promise<void>((done) => recorder.listen(0, "127.0.0.1", done));
      const other = `http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;
      try {
        for (const env of [{ VIBEFRAME_RUNTIME_TOKEN: token }, { VIBEFRAME_RUNTIME_URL: url, VIBEFRAME_RUNTIME_TOKEN: token }]) {
          const listed = await run("remote", ["job", "list", "--runtime-url", other], env);
          expect(listed.code).not.toBe(0);
        }
        expect(seen).toHaveLength(2);
        expect(seen).toEqual([undefined, undefined]);
      } finally {
        await new Promise<void>((done) => recorder.close(() => done()));
      }

      // The runtime itself, named by the flag, is refused too, with a hint at the flag that sends the token.
      const flagged = await run("remote", ["job", "list", "--runtime-url", url], { VIBEFRAME_RUNTIME_TOKEN: token });
      expect(flagged.code).not.toBe(0);
      const refusal = JSON.parse(flagged.stderr) as { code: string; suggestion?: string };
      expect(refusal.code).toBe("RUNTIME_UNAUTHORIZED");
      expect(refusal.suggestion).toContain("--runtime-token");

      // The pair of variables, and the flag with its own token, still reach it.
      expect(parse<{ jobs: Job[] }>(await run("remote", ["job", "list"], { VIBEFRAME_RUNTIME_URL: url, VIBEFRAME_RUNTIME_TOKEN: token })).data.runtimeUrl).toBe(url);
      expect(parse<{ jobs: Job[] }>(await run("remote", ["job", "list", ...byUrl()], { VIBEFRAME_RUNTIME_TOKEN: "wrong-token-0123456789abcdef" })).data.runtimeUrl).toBe(url);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses --runtime-url with --state-dir as a usage error, and answers RUNTIME_NOT_RUNNING naming a URL where nothing listens",
    async () => {
      const both = await run("remote", ["job", "list", "--runtime-url", url, "--state-dir", stateA]);
      expect(both.code).toBe(2);
      expect(JSON.parse(both.stderr)).toMatchObject({ code: "USAGE_ERROR" });

      const closed = await run("remote", ["job", "inspect", "job_nope", "--runtime-url", "http://127.0.0.1:1"]);
      expect(closed.code).not.toBe(0);
      const error = JSON.parse(closed.stderr) as { code: string; error: string };
      expect(error.code).toBe("RUNTIME_NOT_RUNNING");
      expect(error.error).toContain("http://127.0.0.1:1");
      expect(readdirSync(stateB)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "shows the runtime URL and token options in vibe schema job.submit",
    async () => {
      const result = await run("remote", ["schema", "job.submit"]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("runtimeUrl");
      expect(result.stdout).toContain("runtimeToken");
      expect(result.stdout).toContain("VIBEFRAME_RUNTIME_URL");
    },
    TEST_TIMEOUT_MS,
  );

  // The unmet outcome is measured with ffprobe; where FFmpeg is missing the submit is refused instead.
  it.skipIf(!ffmpegToolsAvailable())(
    "exits with JOB_NOT_COMPLETED from submit --wait when the job ends failed, locally and over HTTP, with the job in data",
    async () => {
      // The mock writes the size the params ask, so an outcome that requires another can never be met.
      const unmet = JSON.stringify({ requirements: { resolution: { width: 1280, height: 720 } }, attempts: { max: 2 } });
      for (const [where, output, extra] of [
        ["local", "unmet-local.png", []],
        ["remote", "unmet-remote.png", byUrl()],
      ] as const) {
        const result = await run(where, ["job", "submit", "image.generate", "--params", mockParams(output), "--outcome", unmet, "--wait", ...extra]);
        expect(result.code, result.stdout).toBe(1);
        const failure = JSON.parse(result.stderr) as { success: boolean; code: string; data: { job: Job } };
        expect(failure).toMatchObject({ success: false, code: "JOB_NOT_COMPLETED" });
        expect(failure.data.job).toMatchObject({ state: "failed", error: { code: "OUTCOME_UNMET" } });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
