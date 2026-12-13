/**
 * `vibe capability list` and `vibe operation execute` from the built CLI,
 * with no provider keys, no .env, and an empty config home: discovery lists
 * the five operations, the mock image provider writes a file and prints a
 * completed receipt, and a refused request (unknown operation, unknown
 * parameter, an async operation) exits non-zero with the JSON error envelope
 * on stderr and writes nothing.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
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
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  // The child resolves paths against its real cwd (/private/var on macOS).
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "vibe-operation-")));
  const config = join(cwd, ".config");
  mkdirSync(config);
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

const files = () => readdirSync(cwd).filter((name) => name !== ".config");

describe("vibe capability list", () => {
  it("lists the five operations as JSON without keys, video.generate as async", async () => {
    const result = await run(["capability", "list"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as {
      command: string;
      data: { contractVersion: string; capabilities: Array<{ operation: string; executionMode: string }> };
    };
    expect(envelope.command).toBe("capability list");
    expect(envelope.data.contractVersion).toBe("1");
    expect(envelope.data.capabilities.map((c) => c.operation)).toEqual(["image.generate", "media.resize", "media.thumbnail", "media.inspect", "video.generate"]);
    expect(envelope.data.capabilities.map((c) => c.executionMode)).toEqual(["sync", "sync", "sync", "sync", "async"]);
  });

  it("filters to one operation", async () => {
    const result = await run(["capability", "list", "--operation", "media.inspect"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as { data: { capabilities: Array<{ operation: string }> } };
    expect(envelope.data.capabilities.map((c) => c.operation)).toEqual(["media.inspect"]);
  });
});

describe("vibe operation execute", () => {
  it("runs the mock image provider and prints a completed receipt", async () => {
    const params = { provider: "mock", prompt: "operation test", width: 48, height: 24, output: "mock.png" };
    const result = await run(["operation", "execute", "image.generate", "--params", JSON.stringify(params)]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as {
      command: string;
      costUsd: number;
      data: { receipt: { schemaVersion: string; status: string; provider: string; outputs: Array<{ path: string; width: number; height: number }> } };
    };
    expect(envelope.command).toBe("operation execute");
    expect(envelope.costUsd).toBe(0);
    const { receipt } = envelope.data;
    expect(receipt).toMatchObject({ schemaVersion: "1", status: "completed", provider: "mock" });
    expect(receipt.outputs).toHaveLength(1);
    expect(receipt.outputs[0]).toMatchObject({ path: join(cwd, "mock.png"), width: 48, height: 24 });
    expect(existsSync(join(cwd, "mock.png"))).toBe(true);
  });

  it("refuses an unknown operation with the JSON error envelope and writes nothing", async () => {
    const before = files();
    const result = await run(["operation", "execute", "nope.unknown", "--params", JSON.stringify({ output: "never.png" })]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr) as { success: boolean; code: string; message: string };
    expect(error).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(error.message).toContain("nope.unknown");
    expect(files()).toEqual(before);
  });

  it("refuses a parameter media.resize does not define and writes nothing", async () => {
    const before = files();
    const params = { input: "missing.png", width: 10, height: 10, output: "never.png", bogusParam: 1 };
    const result = await run(["operation", "execute", "media.resize", "--params", JSON.stringify(params)]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr) as { success: boolean; code: string; message: string };
    expect(error).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(error.message).toContain("bogusParam");
    expect(existsSync(join(cwd, "never.png"))).toBe(false);
    expect(files()).toEqual(before);
  });

  it("refuses video.generate, which runs only as a job, and writes nothing", async () => {
    const before = files();
    const result = await run(["operation", "execute", "video.generate", "--params", JSON.stringify({ prompt: "a paper boat", output: "clip.mp4" })]);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr) as { success: boolean; code: string; message: string; suggestion?: string };
    expect(error).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(error.message).toContain("durable job");
    expect(error.suggestion).toContain("vibe job submit video.generate");
    expect(files()).toEqual(before);
  });

  it("refuses --params that is not JSON", async () => {
    const result = await run(["operation", "execute", "media.inspect", "--params", "{not json"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ success: false, code: "USAGE_ERROR" });
  });
});
