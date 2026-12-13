/**
 * The runtime's stable identity, from the built CLI as separate OS
 * processes: `GET /v1/health`, `vibe runtime status --json` and the ready
 * line report the same runtime id; it is unchanged after the runtime is
 * stopped and started again on the same state directory (and status still
 * reports it while none runs); a runtime on another state directory
 * reports another one. The id is no token: it opens no route.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { send } from "../testing/api-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const READY_TIMEOUT_MS = 15_000;
// Three runtime starts and four cold `runtime status` processes: far past vitest's 5 s default.
const TEST_TIMEOUT_MS = 120_000;
const RUNTIME_ID = /^rt_[0-9a-f]{32}$/;

let root: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-runtime-identity-")));
  const config = join(root, ".config");
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
});

afterEach(async () => {
  await Promise.all([...children].map((child) => stop(child, "SIGKILL")));
  rmSync(root, { recursive: true, force: true });
});

function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  return new Promise((done) => {
    children.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.once("exit", () => done());
    child.kill(signal);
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

interface Started {
  child: ChildProcess;
  data: { pid: number; apiUrl: string; runtimeId: string };
  token: string;
}

function start(stateDir: string): Promise<Started> {
  const child = spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", stateDir, "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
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
      const data = (JSON.parse(stdout.slice(0, newline)) as { data: Started["data"] }).data;
      resolveStart({ child, data, token: readFileSync(join(stateDir, "api-token"), "utf-8").trim() });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runtime start exited (${code}) before it was ready; stderr: ${stderr}`));
    });
  });
}

async function healthId(started: Started): Promise<string> {
  const health = await send(started.data.apiUrl, "GET", "/v1/health", { token: started.token });
  expect(health.status, health.text).toBe(200);
  return (health.json as { runtimeId: string }).runtimeId;
}

async function statusOf(stateDir: string): Promise<{ running: boolean; runtimeId?: string }> {
  const status = await run(["runtime", "status", "--state-dir", stateDir, "--json"]);
  expect(status.code, status.stderr).toBe(0);
  return (JSON.parse(status.stdout) as { data: { running: boolean; runtimeId?: string } }).data;
}

describe("the runtime identity", () => {
  it("is the same in health, runtime status and the ready line, survives a restart, and differs for another state directory", async () => {
    const stateDir = join(root, "state");
    // Before any runtime started on it, the directory has no id.
    expect((await statusOf(stateDir)).runtimeId).toBeUndefined();

    const first = await start(stateDir);
    const id = await healthId(first);
    expect(id).toMatch(RUNTIME_ID);
    expect(first.data.runtimeId).toBe(id);
    expect(await statusOf(stateDir)).toMatchObject({ running: true, runtimeId: id });
    expect(readFileSync(join(stateDir, "runtime-id"), "utf-8").trim()).toBe(id);
    expect(statSync(join(stateDir, "runtime-id")).mode & 0o777).toBe(0o600);

    // The id is no credential: it opens nothing.
    const withId = await send(first.data.apiUrl, "GET", "/v1/health", { token: id });
    expect(withId.status).toBe(401);
    expect((withId.json as { error: { code: string } }).error.code).toBe("RUNTIME_UNAUTHORIZED");

    await stop(first.child);
    expect(await statusOf(stateDir)).toMatchObject({ running: false, runtimeId: id });

    const again = await start(stateDir);
    expect(again.data.pid).not.toBe(first.data.pid);
    expect(await healthId(again)).toBe(id);
    expect(again.data.runtimeId).toBe(id);
    expect((await statusOf(stateDir)).runtimeId).toBe(id);

    const otherDir = join(root, "other-state");
    const other = await start(otherDir);
    const otherId = await healthId(other);
    expect(otherId).toMatch(RUNTIME_ID);
    expect(otherId).not.toBe(id);
    expect((await statusOf(otherDir)).runtimeId).toBe(otherId);
    expect(other.data.runtimeId).toBe(otherId);

    await stop(again.child);
    await stop(other.child);
  }, TEST_TIMEOUT_MS);
});
