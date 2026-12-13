/**
 * `vibe job` and `vibe runtime status` from the built CLI with no runtime
 * running: a submit exits non-zero with RUNTIME_NOT_RUNNING and the command
 * that starts one, the reads answer on an absent or empty state directory
 * (and create nothing), an unknown job is JOB_NOT_FOUND, and bad --params,
 * a bad --after, and an unknown --state are usage errors.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

let cwd: string;
let stateDir: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "vibe-job-cmd-")));
  const config = join(cwd, ".config");
  mkdirSync(config);
  stateDir = join(cwd, "state");
  env = { PATH: process.env.PATH ?? "", HOME: cwd, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function run(args: string[]): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args, "--json"],
      { cwd, env, encoding: "utf-8", timeout: 60_000 },
      (_error, stdout, stderr) => resolveRun({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

const mockParams = JSON.stringify({ provider: "mock", prompt: "job test", width: 16, height: 8, output: "job.png" });

describe("vibe job submit without a runtime", () => {
  it("exits non-zero with RUNTIME_NOT_RUNNING and the command that starts one", async () => {
    const result = await run(["job", "submit", "image.generate", "--params", mockParams, "--state-dir", stateDir]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr) as { code: string; retryable: boolean; suggestion: string };
    expect(error.code).toBe("RUNTIME_NOT_RUNNING");
    expect(error.retryable).toBe(true);
    expect(error.suggestion).toContain(`vibe runtime start --state-dir ${stateDir}`);
    expect(existsSync(join(cwd, "job.png"))).toBe(false);
  });

  it("refuses --params that is not JSON, or not an object, before contacting a runtime", async () => {
    const notJson = await run(["job", "submit", "image.generate", "--params", "{bad", "--state-dir", stateDir]);
    expect(notJson.code).toBe(2);
    expect(JSON.parse(notJson.stderr)).toMatchObject({ code: "USAGE_ERROR" });
    expect(String((JSON.parse(notJson.stderr) as { error: string }).error)).toContain("--params is not valid JSON");

    const notObject = await run(["job", "submit", "image.generate", "--params", "[1,2]", "--state-dir", stateDir]);
    expect(notObject.code).toBe(2);
    expect(JSON.parse(notObject.stderr)).toMatchObject({ code: "USAGE_ERROR", error: "--params must be a JSON object." });
  });
});

describe("vibe job reads without a runtime", () => {
  it("lists no jobs on an absent state directory and creates nothing", async () => {
    const result = await run(["job", "list", "--state-dir", stateDir]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as {
      command: string;
      costUsd: number;
      data: { jobs: unknown[]; counts: Record<string, number>; runtimeRunning: boolean; stateDir: string };
    };
    expect(envelope.command).toBe("job list");
    expect(envelope.costUsd).toBe(0);
    expect(envelope.data).toMatchObject({ jobs: [], runtimeRunning: false, stateDir });
    expect(Object.values(envelope.data.counts).every((n) => n === 0)).toBe(true);
    expect(existsSync(stateDir)).toBe(false);
  });

  it("lists no jobs on an empty state directory", async () => {
    const empty = join(cwd, "empty-state");
    mkdirSync(empty);
    const result = await run(["job", "list", "--state-dir", empty]);
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { data: { jobs: unknown[] } }).data.jobs).toEqual([]);
  });

  it("answers inspect and events for an unknown job with JOB_NOT_FOUND", async () => {
    for (const sub of ["inspect", "events"]) {
      const result = await run(["job", sub, "job_missing", "--state-dir", stateDir]);
      expect(result.code, sub).toBe(3);
      expect(JSON.parse(result.stderr), sub).toMatchObject({ code: "JOB_NOT_FOUND" });
    }
  });

  it("refuses an unknown --state and a negative --after", async () => {
    const state = await run(["job", "list", "--state", "sleeping", "--state-dir", stateDir]);
    expect(state.code).toBe(2);
    expect(JSON.parse(state.stderr)).toMatchObject({ code: "USAGE_ERROR" });

    const after = await run(["job", "events", "job_missing", "--after", "-1", "--state-dir", stateDir]);
    expect(after.code).toBe(2);
    expect(JSON.parse(after.stderr)).toMatchObject({ code: "USAGE_ERROR" });
  });

  it("cancel and retry need the runtime", async () => {
    for (const args of [["cancel", "job_missing"], ["retry", "job_missing", "--acknowledge-unknown"]]) {
      const result = await run(["job", ...args, "--state-dir", stateDir]);
      expect(result.code, args[0]).toBe(1);
      expect(JSON.parse(result.stderr), args[0]).toMatchObject({ code: "RUNTIME_NOT_RUNNING" });
    }
  });
});

describe("vibe runtime status without a runtime", () => {
  it("reports not running with the start hint and zero counts", async () => {
    const result = await run(["runtime", "status", "--state-dir", stateDir]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as { command: string; data: Record<string, unknown> };
    expect(envelope.command).toBe("runtime status");
    expect(envelope.data).toMatchObject({ running: false, stateDir, startHint: `vibe runtime start --state-dir ${stateDir}` });
    expect(envelope.data.success).toBeUndefined();
    expect(envelope.data.pid).toBeUndefined();
  });

  it("refuses a --concurrency that is not a positive integer before taking the state directory", async () => {
    const result = await run(["runtime", "start", "--concurrency", "0", "--state-dir", stateDir]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ code: "USAGE_ERROR" });
    expect(existsSync(stateDir)).toBe(false);
  });
});
