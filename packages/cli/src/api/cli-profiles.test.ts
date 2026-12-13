/**
 * `vibe job` against named runtime profiles, from the built CLI as
 * separate OS processes (in the style of `cli-remote.test.ts`).
 *
 * Two runtimes run on state directories A and B, each with its own API
 * token. The user config (under `VIBEFRAME_CONFIG_HOME`) defines profile
 * `alpha` (A, token from `tokenEnv`), profile `beta` (B, token from an
 * owner-only `tokenFile`) and profile `recorder`, whose URL is a recording
 * HTTP server standing in for any other host. The calling processes have
 * `VIBEFRAME_RUNTIME_DIR` set to a third, empty directory C and run from a
 * fourth, so they reach A and B only over HTTP.
 *
 * - submit, inspect, list, events, cancel and retry each reach the
 *   selected runtime, by `--runtime-profile` and by
 *   `$VIBEFRAME_RUNTIME_PROFILE`: the answer names its `runtimeUrl` and
 *   state directory, the job lands in that runtime's store only, and C
 *   stays empty.
 * - Token isolation: the recorder receives its own profile's token only,
 *   never `--runtime-token`, `$VIBEFRAME_RUNTIME_TOKEN` or another
 *   profile's token, and a `--runtime-url` given while a profile is in the
 *   environment receives no profile token.
 * - Usage errors that send nothing: an unknown profile, a profile with
 *   `--runtime-url`, a profile with `--state-dir`, a profile with
 *   `--runtime-token`, and both environment selectors at once.
 * - No token text appears in any command's stdout or stderr.
 * - `--caller-application`, `--caller-correlation-id`,
 *   `--caller-project-ref` and `list --correlation-id` round trip over a
 *   profile and on the local path.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Job, JobEvent } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { readStore } from "../runtime/executors.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const READY_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 120_000;
const RECORDER_TOKEN = "recorder-profile-token-0123456789abcdef";
const FOREIGN_TOKEN = "foreign-token-never-sent-0123456789";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface Envelope<T = Record<string, unknown>> {
  command: string;
  data: T & { runtimeUrl?: string; stateDir: string };
}

interface Started {
  child: ChildProcess;
  url: string;
  token: string;
}

let root: string;
let stateA: string;
let stateB: string;
let stateC: string;
let elsewhere: string;
let baseEnv: NodeJS.ProcessEnv;
const runtimes: Started[] = [];
let a: Started;
let b: Started;
let recorder: Server;
let recorderUrl: string;
/** The Authorization header of each request the recorder received (undefined for none). */
const seen: Array<string | undefined> = [];
/** Every CLI run, to check that no token was printed. */
const runs: Run[] = [];

const mockParams = (output: string) => JSON.stringify({ provider: "mock", prompt: "profile job", width: 16, height: 8, output });
const grokParams = JSON.stringify({ provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" });

function startRuntime(stateDir: string): Promise<Started> {
  const child = spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", stateDir, "--show-api-token", "--json"], {
    cwd: root,
    // A fake key: the Grok jobs wait for approval and are never sent.
    env: { ...baseEnv, XAI_API_KEY: "fake-xai-key-for-cli-profiles" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      const ready = (JSON.parse(stdout.slice(0, newline)) as { data: { apiUrl: string; apiToken: string } }).data;
      resolveReady({ child, url: ready.apiUrl, token: ready.apiToken });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runtime start exited (${code}) before it was ready; stderr: ${stderr}`));
    });
  });
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-cli-profiles-")));
  stateA = join(root, "state-a");
  stateB = join(root, "state-b");
  stateC = join(root, "state-c");
  elsewhere = join(root, "elsewhere");
  const config = join(root, ".config");
  for (const dir of [stateC, elsewhere, config]) mkdirSync(dir);
  for (const dir of [stateA, stateB]) {
    mkdirSync(dir, { mode: 0o700 });
    const written = writePolicy(dir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
    if (!written.ok) throw new Error(written.failure.error);
  }
  baseEnv = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };

  [a, b] = await Promise.all([startRuntime(stateA), startRuntime(stateB)]);
  runtimes.push(a, b);
  expect(a.token).not.toBe(b.token);

  recorder = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ schemaVersion: "1", error: { code: "RUNTIME_UNAUTHORIZED", message: "refused", retryable: false, exitCode: 1 } }));
  });
  await new Promise<void>((done) => recorder.listen(0, "127.0.0.1", done));
  recorderUrl = `http://127.0.0.1:${(recorder.address() as AddressInfo).port}`;

  const betaTokenFile = join(config, "beta-token");
  writeFileSync(betaTokenFile, `${b.token}\n`, { mode: 0o600 });
  // JSON is YAML: the user config with the three profiles.
  writeFileSync(
    join(config, "config.yaml"),
    JSON.stringify({
      version: "1.0.0",
      runtimes: {
        alpha: { url: a.url, tokenEnv: "ALPHA_RUNTIME_TOKEN" },
        beta: { url: b.url, tokenFile: betaTokenFile },
        recorder: { url: recorderUrl, tokenEnv: "RECORDER_RUNTIME_TOKEN" },
      },
    }),
  );
}, READY_TIMEOUT_MS * 2 + 5_000);

afterAll(async () => {
  await Promise.all(
    runtimes.map(
      ({ child }) =>
        new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGTERM");
        }),
    ),
  );
  if (recorder) await new Promise<void>((done) => recorder.close(() => done()));
  rmSync(root, { recursive: true, force: true });
});

/** The CLI with --json from a process whose default state directory is the empty C, with the profiles' token variables set. */
function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  const env = {
    ...baseEnv,
    VIBEFRAME_RUNTIME_DIR: stateC,
    ALPHA_RUNTIME_TOKEN: a.token,
    RECORDER_RUNTIME_TOKEN: RECORDER_TOKEN,
    ...extraEnv,
  };
  return new Promise((resolveRun) => {
    const child = execFile(process.execPath, [CLI, ...args, "--json"], { cwd: elsewhere, env, encoding: "utf-8", timeout: 60_000 }, (_error, stdout, stderr) => {
      const result = { code: child.exitCode, stdout, stderr };
      runs.push(result);
      resolveRun(result);
    });
  });
}

function parse<T>(result: Run): Envelope<T> {
  expect(result.code, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Envelope<T>;
}

function usageRefusal(result: Run): { code: string; error: string } {
  expect(result.code, result.stdout).toBe(2);
  expect(result.stdout).toBe("");
  const error = JSON.parse(result.stderr) as { code: string; error: string };
  expect(error.code).toBe("USAGE_ERROR");
  return error;
}

const jobIds = (stateDir: string) => readStore(stateDir, (store) => store.listJobs().map((job) => job.id));

describe("vibe job with runtime profiles", () => {
  it(
    "reaches the selected runtime with submit, inspect, list, events, cancel and retry, by flag and by $VIBEFRAME_RUNTIME_PROFILE",
    async () => {
      const cases = [
        { name: "alpha", runtime: a, stateDir: stateA, other: stateB, select: ["--runtime-profile", "alpha"], env: {} },
        { name: "beta", runtime: b, stateDir: stateB, other: stateA, select: [] as string[], env: { VIBEFRAME_RUNTIME_PROFILE: "beta" } },
      ];
      for (const { name, runtime, stateDir, other, select, env } of cases) {
        const reached = <T>(envelope: Envelope<T>): Envelope<T> => {
          expect(envelope.data.runtimeUrl).toBe(runtime.url);
          expect(envelope.data.stateDir).toBe(stateDir);
          return envelope;
        };
        const caller = { application: `app ${name}`, correlationId: `corr-${name}`, externalProjectRef: `projects/${name}/ünï` };
        const callerFlags = ["--caller-application", caller.application, "--caller-correlation-id", caller.correlationId, "--caller-project-ref", caller.externalProjectRef];

        const submitted = reached(parse<{ job: Job }>(await run(["job", "submit", "image.generate", "--params", mockParams(`${name}.png`), "--wait", ...callerFlags, ...select], env)));
        const job = submitted.data.job;
        expect(job.state).toBe("completed");
        expect(job.caller).toEqual(caller);
        expect(job.correlationId).toBe(caller.correlationId);
        expect(jobIds(stateDir)).toContain(job.id);
        expect(jobIds(other)).not.toContain(job.id);

        const inspected = reached(parse<{ job: Job }>(await run(["job", "inspect", job.id, ...select], env)));
        expect(inspected.data.job.caller).toEqual(caller);

        const listed = reached(parse<{ jobs: Job[] }>(await run(["job", "list", "--correlation-id", caller.correlationId, ...select], env)));
        expect(listed.data.jobs.map((entry) => entry.id)).toEqual([job.id]);
        expect(listed.data.jobs[0].caller).toEqual(caller);
        const none = reached(parse<{ jobs: Job[] }>(await run(["job", "list", "--correlation-id", "corr-unknown", ...select], env)));
        expect(none.data.jobs).toEqual([]);

        const events = reached(parse<{ jobId: string; events: Array<JobEvent & { caller?: unknown }> }>(await run(["job", "events", job.id, ...select], env)));
        expect(events.data.jobId).toBe(job.id);
        expect(events.data.events.length).toBeGreaterThan(0);
        for (const event of events.data.events) expect(event.caller).toEqual(caller);

        const waiting = reached(parse<{ job: Job }>(await run(["job", "submit", "video.generate", "--params", grokParams, ...select], env)));
        expect(waiting.data.job.state).toBe("waiting_approval");
        expect(jobIds(stateDir)).toContain(waiting.data.job.id);
        const cancelled = reached(parse<{ job: Job }>(await run(["job", "cancel", waiting.data.job.id, ...select], env)));
        expect(cancelled.data.job.state).toBe("cancelled");
        const retried = reached(parse<{ job: Job }>(await run(["job", "retry", waiting.data.job.id, ...select], env)));
        expect(retried.data.job.state).toBe("waiting_approval");
        expect(jobIds(other)).not.toContain(waiting.data.job.id);
      }
      expect(readdirSync(stateC)).toEqual([]);
      expect(seen).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "attaches caller context and lists by correlation id on the local path too",
    async () => {
      const caller = { application: "local app", correlationId: "corr-local", externalProjectRef: "https://example.test/p/1?x=y" };
      const submitted = parse<{ job: Job }>(
        await run([
          "job",
          "submit",
          "image.generate",
          "--params",
          mockParams("local.png"),
          "--wait",
          "--state-dir",
          stateA,
          "--caller-application",
          caller.application,
          "--caller-correlation-id",
          caller.correlationId,
          "--caller-project-ref",
          caller.externalProjectRef,
        ]),
      );
      expect(submitted.data.runtimeUrl).toBeUndefined();
      expect(submitted.data.job.caller).toEqual(caller);
      expect(submitted.data.job.request.via).toBe("cli");

      const listed = parse<{ jobs: Job[] }>(await run(["job", "list", "--state-dir", stateA, "--correlation-id", caller.correlationId]));
      expect(listed.data.jobs.map((job) => job.id)).toEqual([submitted.data.job.id]);
      // The same job is found by the same id over HTTP.
      const remote = parse<{ jobs: Job[] }>(await run(["job", "list", "--runtime-profile", "alpha", "--correlation-id", caller.correlationId]));
      expect(remote.data.jobs.map((job) => job.id)).toEqual([submitted.data.job.id]);
      expect(remote.data.jobs[0].caller).toEqual(caller);

      // An over-long caller field is refused before anything is submitted.
      const before = jobIds(stateA).length;
      const tooLong = await run(["job", "submit", "image.generate", "--params", mockParams("long.png"), "--state-dir", stateA, "--caller-application", "x".repeat(257)]);
      expect(tooLong.code).toBe(2);
      expect(JSON.parse(tooLong.stderr)).toMatchObject({ code: "USAGE_ERROR" });
      expect(jobIds(stateA)).toHaveLength(before);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "sends a profile's token only to its URL, and --runtime-token, $VIBEFRAME_RUNTIME_TOKEN and other profiles' tokens never to it",
    async () => {
      seen.length = 0;
      // The flag wins over $VIBEFRAME_RUNTIME_URL; the environment's token stays with the environment's URL.
      const byFlag = await run(["job", "list", "--runtime-profile", "recorder"], { VIBEFRAME_RUNTIME_URL: a.url, VIBEFRAME_RUNTIME_TOKEN: FOREIGN_TOKEN });
      expect(byFlag.code).not.toBe(0);
      expect(JSON.parse(byFlag.stderr)).toMatchObject({ code: "RUNTIME_UNAUTHORIZED" });
      const byEnv = await run(["job", "inspect", "job_any"], { VIBEFRAME_RUNTIME_PROFILE: "recorder", VIBEFRAME_RUNTIME_TOKEN: FOREIGN_TOKEN });
      expect(byEnv.code).not.toBe(0);
      expect(seen).toEqual([`Bearer ${RECORDER_TOKEN}`, `Bearer ${RECORDER_TOKEN}`]);

      // --runtime-token with a profile is refused before anything is sent.
      usageRefusal(await run(["job", "list", "--runtime-profile", "recorder", "--runtime-token", FOREIGN_TOKEN]));
      usageRefusal(await run(["job", "list", "--runtime-token", FOREIGN_TOKEN], { VIBEFRAME_RUNTIME_PROFILE: "recorder" }));
      expect(seen).toHaveLength(2);

      // A --runtime-url wins over the profile in the environment and gets none of its token.
      const flagged = await run(["job", "list", "--runtime-url", recorderUrl], { VIBEFRAME_RUNTIME_PROFILE: "alpha" });
      expect(flagged.code).not.toBe(0);
      expect(seen).toEqual([`Bearer ${RECORDER_TOKEN}`, `Bearer ${RECORDER_TOKEN}`, undefined]);

      // Only the recorder's own token ever reached it.
      for (const header of seen) {
        expect(header ?? "").not.toContain(a.token);
        expect(header ?? "").not.toContain(b.token);
        expect(header ?? "").not.toContain(FOREIGN_TOKEN);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses an unknown profile, a profile with --runtime-url or --state-dir, and two environment selectors, as usage errors that send nothing",
    async () => {
      seen.length = 0;
      const jobsBefore = [jobIds(stateA).length, jobIds(stateB).length];

      const unknown = usageRefusal(await run(["job", "submit", "image.generate", "--params", mockParams("u.png"), "--runtime-profile", "nope"], { VIBEFRAME_RUNTIME_URL: recorderUrl }));
      expect(unknown.error).toContain('"nope"');
      expect(unknown.error).toContain("alpha, beta, recorder");
      usageRefusal(await run(["job", "list"], { VIBEFRAME_RUNTIME_PROFILE: "nope" }));

      usageRefusal(await run(["job", "list", "--runtime-profile", "recorder", "--runtime-url", recorderUrl]));
      usageRefusal(await run(["job", "cancel", "job_any", "--runtime-profile", "recorder", "--state-dir", stateA]));
      const both = usageRefusal(await run(["job", "retry", "job_any"], { VIBEFRAME_RUNTIME_PROFILE: "recorder", VIBEFRAME_RUNTIME_URL: recorderUrl }));
      expect(both.error).toContain("VIBEFRAME_RUNTIME_PROFILE");

      expect(seen).toEqual([]);
      expect([jobIds(stateA).length, jobIds(stateB).length]).toEqual(jobsBefore);
      expect(readdirSync(stateC)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "prints no token in any command's stdout or stderr",
    () => {
      expect(runs.length).toBeGreaterThan(20);
      for (const { stdout, stderr } of runs) {
        for (const token of [a.token, b.token, RECORDER_TOKEN, FOREIGN_TOKEN]) {
          expect(stdout).not.toContain(token);
          expect(stderr).not.toContain(token);
        }
      }
    },
  );
});
