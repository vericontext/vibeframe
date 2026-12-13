/**
 * A runtime bound to a non-loopback address, as on a host reached over a
 * private network, from the built CLI as a separate OS process. It is
 * started with `--api-host 0.0.0.0` and its tokens from the environment
 * (`VIBEFRAME_API_TOKEN`, `VIBEFRAME_API_APPROVAL_TOKEN`), so no token
 * file is written and the ready line carries no token, and it is called
 * over 127.0.0.1:
 *
 * - 200 with the API token, 401 without it, with a wrong one, and with
 *   the approval token on a route other than approve;
 * - approving a job waiting for approval with the API token is 403
 *   `APPROVAL_NOT_ALLOWED` and the job keeps waiting; the approval token
 *   is accepted by the approve route;
 * - with `--api-no-auth` it refuses to start (`API_BIND_UNSAFE`) even with
 *   both tokens in the environment.
 *
 * The M5 test "refuses a non-loopback --api-host with --api-no-auth: exit
 * non-zero, API_BIND_UNSAFE, nothing listening and no lock" in
 * `api/process.test.ts` covers the refusal without tokens in the
 * environment. Everything runs on this machine: no remote host is used.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writePolicy } from "../policy/policy.js";
import { send } from "../testing/api-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const READY_TIMEOUT_MS = 15_000;
// Each test spawns the built CLI: past vitest's 5 s default on a loaded machine.
const TEST_TIMEOUT_MS = 120_000;
const API_TOKEN = "remote-bind-api-token-0123456789abcdef";
const APPROVAL_TOKEN = "remote-bind-approval-token-0123456789abcdef";

let root: string;
let stateDir: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-remote-bind-")));
  stateDir = join(root, "state");
  const config = join(root, ".config");
  mkdirSync(config);
  mkdirSync(stateDir, { mode: 0o700 });
  const written = writePolicy(stateDir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
  if (!written.ok) throw new Error(written.failure.error);
  env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    VIBE_NO_DOTENV: "1",
    VIBEFRAME_CONFIG_HOME: config,
    VIBEFRAME_API_TOKEN: API_TOKEN,
    VIBEFRAME_API_APPROVAL_TOKEN: APPROVAL_TOKEN,
    // A fake key: the Grok job waits for approval and is never sent.
    XAI_API_KEY: "fake-xai-key-for-remote-bind",
  };
});

afterEach(async () => {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((done) => {
          children.delete(child);
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGTERM");
        }),
    ),
  );
  rmSync(root, { recursive: true, force: true });
});

interface Ready {
  line: string;
  data: { apiUrl: string; apiToken?: string; apiTokenFile?: string };
}

function start(extra: string[] = []): Promise<Ready> {
  const child = spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", stateDir, "--json", ...extra], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolveStart, reject) => {
    const timer = setTimeout(() => reject(new Error(`not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      const line = stdout.slice(0, newline);
      resolveStart({ line, data: (JSON.parse(line) as { data: Ready["data"] }).data });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runtime start exited (${code}) before it was ready; stderr: ${stderr}`));
    });
  });
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf-8", timeout: 30_000 }, (_error, stdout, stderr) => {
      children.delete(child);
      resolveRun({ code: child.exitCode, stdout, stderr });
    });
    children.add(child);
  });
}

const errorCode = (json: Record<string, unknown> | undefined): unknown => (json?.error as { code?: unknown } | undefined)?.code;

describe("a runtime bound to 0.0.0.0 with its tokens from the environment", () => {
  it("serves the API token over 127.0.0.1, refuses requests without it with 401, and refuses approval with the API token with 403", async () => {
    const ready = await start(["--api-host", "0.0.0.0"]);
    const bound = new URL(ready.data.apiUrl);
    expect(bound.hostname).toBe("0.0.0.0");
    const base = `http://127.0.0.1:${bound.port}`;
    // The tokens came from the environment: none is printed and no token file is written.
    expect(ready.data.apiToken).toBeUndefined();
    expect(ready.line).not.toContain(API_TOKEN);
    expect(ready.line).not.toContain(APPROVAL_TOKEN);
    expect(existsSync(join(stateDir, "api-token"))).toBe(false);
    expect(existsSync(join(stateDir, "api-approval-token"))).toBe(false);

    const health = await send(base, "GET", "/v1/health", { token: API_TOKEN });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ status: "ok", stateDir });

    for (const token of [null, "wrong-token-0123456789abcdef", APPROVAL_TOKEN]) {
      const refused = await send(base, "GET", "/v1/health", { token });
      expect(refused.status).toBe(401);
      expect(errorCode(refused.json)).toBe("RUNTIME_UNAUTHORIZED");
    }
    expect((await send(base, "GET", "/v1/jobs", { token: null })).status).toBe(401);

    const submitted = await send(base, "POST", "/v1/jobs", {
      token: API_TOKEN,
      body: { operation: "video.generate", params: { provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" } },
    });
    expect(submitted.status).toBe(201);
    const job = (submitted.json as { job: { id: string; state: string } }).job;
    expect(job.state).toBe("waiting_approval");

    const byApiToken = await send(base, "POST", `/v1/jobs/${job.id}/approve`, { token: API_TOKEN });
    expect(byApiToken.status).toBe(403);
    expect(errorCode(byApiToken.json)).toBe("APPROVAL_NOT_ALLOWED");
    const after = await send(base, "GET", `/v1/jobs/${job.id}`, { token: API_TOKEN });
    expect((after.json as { job: { state: string } }).job.state).toBe("waiting_approval");

    // The approval token gets past the approve route's check (a job that does not exist, so nothing is sent).
    const byApprovalToken = await send(base, "POST", "/v1/jobs/job_does_not_exist/approve", { token: APPROVAL_TOKEN });
    expect(byApprovalToken.status).toBe(404);
    expect(errorCode(byApprovalToken.json)).toBe("JOB_NOT_FOUND");
  }, TEST_TIMEOUT_MS);

  it("still refuses to start with --api-no-auth on 0.0.0.0 (API_BIND_UNSAFE), with both tokens in the environment", async () => {
    const result = await run(["runtime", "start", "--state-dir", stateDir, "--api-host", "0.0.0.0", "--api-no-auth", "--json"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({ code: "API_BIND_UNSAFE", data: { host: "0.0.0.0" } });
    expect(existsSync(join(stateDir, "runtime.lock"))).toBe(false);
  }, TEST_TIMEOUT_MS);
});
