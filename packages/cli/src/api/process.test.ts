/**
 * The execution API from the built CLI, as separate OS processes, with no
 * provider keys and an empty config home. `vibe runtime start` with a
 * non-loopback `--api-host` and `--api-no-auth` exits non-zero with
 * API_BIND_UNSAFE and leaves nothing behind; a normal start prints the
 * API's URL and never the token in its ready line, serves the token from
 * its owner-only token file, answers 401 without it, and `vibe runtime
 * status` reports the URL. `--show-api-token` prints the token.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { send } from "../testing/api-runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const READY_TIMEOUT_MS = 15_000;

let root: string;
let stateDir: string;
let env: NodeJS.ProcessEnv;
const children = new Set<ChildProcess>();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-api-process-")));
  stateDir = join(root, "state");
  const config = join(root, ".config");
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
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
  rmSync(root, { recursive: true, force: true });
});

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf-8", timeout: 30_000 }, (_error, stdout, stderr) => {
      children.delete(child);
      resolveRun({ code: child.exitCode, stdout, stderr });
    });
    children.add(child);
  });
}

interface Ready {
  line: string;
  data: { pid: number; apiUrl: string; apiTokenFile?: string; apiToken?: string };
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

describe("vibe runtime start and the execution API", () => {
  it("refuses a non-loopback --api-host with --api-no-auth: exit non-zero, API_BIND_UNSAFE, nothing listening and no lock", async () => {
    const result = await run(["runtime", "start", "--state-dir", stateDir, "--api-host", "0.0.0.0", "--api-no-auth", "--json"]);
    expect(result.code).toBe(2);
    const error = JSON.parse(result.stderr) as { code: string; data: { host: string } };
    expect(error).toMatchObject({ code: "API_BIND_UNSAFE", data: { host: "0.0.0.0" } });
    expect(result.stdout).toBe("");
    expect(existsSync(join(stateDir, "runtime.lock"))).toBe(false);
    const status = await run(["runtime", "status", "--state-dir", stateDir, "--json"]);
    expect((JSON.parse(status.stdout) as { data: { running: boolean } }).data.running).toBe(false);
  });

  it("prints the API URL and no token in the ready line, serves the token from its owner-only file, and reports the URL in status", async () => {
    const ready = await start();
    expect(ready.data.apiUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(ready.data.apiToken).toBeUndefined();
    expect(ready.data.apiTokenFile).toBe(join(stateDir, "api-token"));
    expect(statSync(join(stateDir, "api-token")).mode & 0o777).toBe(0o600);
    const token = readFileSync(join(stateDir, "api-token"), "utf-8").trim();
    expect(ready.line).not.toContain(token);

    expect((await send(ready.data.apiUrl, "GET", "/v1/health")).status).toBe(401);
    const health = await send(ready.data.apiUrl, "GET", "/v1/health", { token });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({ status: "ok", pid: ready.data.pid, stateDir });

    const status = await run(["runtime", "status", "--state-dir", stateDir, "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ data: { running: true, apiUrl: ready.data.apiUrl } });
  });

  it("prints the token with --show-api-token", async () => {
    const ready = await start(["--show-api-token"]);
    expect(ready.data.apiToken).toBe(readFileSync(join(stateDir, "api-token"), "utf-8").trim());
    expect((await send(ready.data.apiUrl, "GET", "/v1/health", { token: ready.data.apiToken })).status).toBe(200);
  });
});
