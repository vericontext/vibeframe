/**
 * `vibe capability list` and `vibe operation execute|validate|estimate` from
 * the built CLI, with no provider keys, no .env, and an empty config home:
 * discovery lists the six operations, the mock image provider writes a
 * file and prints a completed receipt, and a refused request (unknown
 * operation, unknown parameter, an async operation) exits non-zero with the
 * JSON error envelope on stderr and writes nothing. validate and estimate
 * print structured results, refuse what execute refuses (policy refusals
 * included), and leave no file, no job, and no runtime state behind.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args, "--json"],
      { cwd, env: { ...env, ...extraEnv }, encoding: "utf-8", timeout: 60_000 },
      (_error, stdout, stderr) => resolveRun({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

const files = () => readdirSync(cwd).filter((name) => name !== ".config");

describe("vibe capability list", () => {
  it("lists the six operations as JSON without keys, video.generate as async", async () => {
    const result = await run(["capability", "list"]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as {
      command: string;
      data: { contractVersion: string; capabilities: Array<{ operation: string; executionMode: string }> };
    };
    expect(envelope.command).toBe("capability list");
    expect(envelope.data.contractVersion).toBe("1");
    expect(envelope.data.capabilities.map((c) => c.operation)).toEqual(["image.generate", "media.resize", "media.thumbnail", "media.inspect", "media.transcode", "video.generate"]);
    expect(envelope.data.capabilities.map((c) => c.executionMode)).toEqual(["sync", "sync", "sync", "sync", "sync", "async"]);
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

describe("vibe operation validate and estimate", () => {
  /** Nothing in the working directory changed and no runtime state directory was created. */
  function expectNothingWritten(before: string[]): void {
    expect(files()).toEqual(before);
    expect(existsSync(join(cwd, ".config", "runtime"))).toBe(false);
  }

  it("estimates a local operation at exactly zero without touching its input or output", async () => {
    const before = files();
    const params = { input: "missing.png", width: 32, height: 16, output: "never.png" };
    const result = await run(["operation", "estimate", "media.resize", "--params", JSON.stringify(params)]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as { command: string; costUsd: number; data: Record<string, unknown> };
    expect(envelope.command).toBe("operation estimate");
    expect(envelope.costUsd).toBe(0);
    expect(envelope.data).toMatchObject({
      operation: "media.resize",
      provider: null,
      location: "local",
      executionMode: "sync",
      estimate: { status: "estimated", usd: "0.00" },
      decision: { outcome: "allowed", rules: [] },
      refusal: null,
    });
    expectNothingWritten(before);
  });

  it("estimates a priced paid request from the catalog as a decimal string, with no key", async () => {
    const before = files();
    const params = { provider: "openai", prompt: "a title card", output: "card.png" };
    const result = await run(["operation", "estimate", "image.generate", "--params", JSON.stringify(params)]);
    expect(result.code).toBe(0);
    const { data } = JSON.parse(result.stdout) as { data: { provider: string; location: string; estimate: { status: string; usd: string; basis: string } } };
    expect(data).toMatchObject({ provider: "openai", location: "remote", estimate: { status: "estimated", basis: "catalog" } });
    expect(data.estimate.usd).toMatch(/^\d+\.\d{2,6}$/);
    expect(Number(data.estimate.usd)).toBeGreaterThan(0);
    expectNothingWritten(before);
  });

  it("validates a mock image request without drawing it", async () => {
    const before = files();
    const params = { provider: "mock", prompt: "validate only", width: 48, height: 24, output: "validated.png" };
    const result = await run(["operation", "validate", "image.generate", "--params", JSON.stringify(params)]);
    expect(result.code).toBe(0);
    const envelope = JSON.parse(result.stdout) as { command: string; costUsd: number; data: Record<string, unknown> };
    expect(envelope.command).toBe("operation validate");
    expect(envelope.costUsd).toBe(0);
    expect(envelope.data).toMatchObject({
      valid: true,
      operation: "image.generate",
      provider: "mock",
      location: "local",
      decision: { outcome: "allowed" },
      estimate: { status: "estimated", usd: "0.00" },
    });
    expect(existsSync(join(cwd, "validated.png"))).toBe(false);
    expectNothingWritten(before);
  });

  it("refuses a parameter the operation does not define, as execute does", async () => {
    const params = { input: "missing.png", width: 10, height: 10, output: "never.png", bogusParam: 1 };
    const validated = await run(["operation", "validate", "media.resize", "--params", JSON.stringify(params)]);
    const executed = await run(["operation", "execute", "media.resize", "--params", JSON.stringify(params)]);
    expect(validated.code).toBe(executed.code);
    expect(validated.stdout).toBe("");
    const error = JSON.parse(validated.stderr) as { code: string; message: string };
    expect(error).toMatchObject({ code: "USAGE_ERROR" });
    expect(error.message).toBe((JSON.parse(executed.stderr) as { message: string }).message);
  });

  it("returns the policy refusal execute returns, and estimate reports it without enforcing it", async () => {
    const stateDir = join(cwd, ".config", "policy-state");
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(join(stateDir, "policy.json"), JSON.stringify({ allowedOperations: ["media.inspect"] }), { mode: 0o600 });
    const before = files();
    const params = JSON.stringify({ provider: "mock", prompt: "x", width: 8, height: 8, output: "denied.png" });
    const policyEnv = { VIBEFRAME_RUNTIME_DIR: stateDir };

    const validated = await run(["operation", "validate", "image.generate", "--params", params], policyEnv);
    const executed = await run(["operation", "execute", "image.generate", "--params", params], policyEnv);
    for (const result of [validated, executed]) {
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toMatchObject({ code: "POLICY_DENIED", data: { rule: "allowed_operations" } });
    }

    const estimated = await run(["operation", "estimate", "image.generate", "--params", params], policyEnv);
    expect(estimated.code).toBe(0);
    expect(JSON.parse(estimated.stdout)).toMatchObject({
      data: { estimate: { status: "estimated", usd: "0.00" }, decision: null, refusal: { code: "POLICY_DENIED", data: { rule: "allowed_operations" } } },
    });
    expect(existsSync(join(cwd, "denied.png"))).toBe(false);
    expect(files()).toEqual(before);
    expect(readdirSync(stateDir)).toEqual(["policy.json"]);
  });
});
