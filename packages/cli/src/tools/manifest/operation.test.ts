/**
 * capability_list, operation_execute, operation_validate, and
 * operation_estimate through the MCP dispatcher: the same capability data
 * as listCapabilities(), a receipt for a mock image run, a structured
 * failure (success false, nothing written) for an unknown operation and for
 * an unknown parameter, and validate and estimate results that run nothing,
 * write nothing, and reach no provider.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VIDEO_GENERATOR_PROVIDERS } from "@vibeframe/ai-providers";

import { VIDEO_PROVIDER_ENV } from "../../commands/_shared/video-jobs.js";
import { CONTRACT_VERSION, listCapabilities } from "../../execution/index.js";
import { writePolicy } from "../../policy/policy.js";
import { createFakeProviderNetwork } from "../../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../adapters/mcp.js";
import { manifest } from "./index.js";

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-operation-mcp-"));
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const dispatch = buildMcpDispatcher(manifest);
  const response = await dispatch(name, args);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

describe("capability_list", () => {
  it("returns the same descriptors as listCapabilities()", async () => {
    const result = await call("capability_list", {});
    expect(result).toEqual({ success: true, contractVersion: CONTRACT_VERSION, capabilities: listCapabilities() });
  });

  it("filters to one operation", async () => {
    const result = await call("capability_list", { operation: "media.resize" });
    expect((result.capabilities as Array<{ operation: string }>).map((c) => c.operation)).toEqual(["media.resize"]);
  });

  it("lists video.generate as an async operation", async () => {
    const result = await call("capability_list", { operation: "video.generate" });
    expect(result.capabilities).toEqual([expect.objectContaining({ operation: "video.generate", executionMode: "async", cost: expect.objectContaining({ kind: "paid" }) })]);
  });
});

describe("operation_execute", () => {
  it("returns a completed receipt for a mock image run", async () => {
    const result = await call("operation_execute", {
      operation: "image.generate",
      params: { provider: "mock", prompt: "mcp test", width: 32, height: 16, output: "mcp.png" },
    });
    expect(result.success).toBe(true);
    const receipt = result.receipt as { schemaVersion: string; status: string; provider: string; outputs: Array<{ path: string; width: number; height: number }> };
    expect(receipt).toMatchObject({ schemaVersion: CONTRACT_VERSION, status: "completed", provider: "mock" });
    expect(receipt.outputs[0]).toMatchObject({ path: join(cwd, "mcp.png"), width: 32, height: 16 });
    expect(existsSync(join(cwd, "mcp.png"))).toBe(true);
  });

  it("fails with a structured error for an unknown operation", async () => {
    const result = await call("operation_execute", { operation: "nope.unknown", params: { output: "never.png" } });
    expect(result).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(String(result.error)).toContain("nope.unknown");
    expect(result.receipt).toBeUndefined();
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("fails with a structured error for a parameter the operation does not define", async () => {
    const result = await call("operation_execute", {
      operation: "image.generate",
      params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "never.png", bogusParam: 1 },
    });
    expect(result).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(String(result.error)).toContain("bogusParam");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("refuses an async operation with a hint to submit it as a job, and writes nothing", async () => {
    const provider = VIDEO_GENERATOR_PROVIDERS[0];
    vi.stubEnv(VIDEO_PROVIDER_ENV[provider], "test-video-key");
    const result = await call("operation_execute", { operation: "video.generate", params: { provider, prompt: "x", output: "clip.mp4" } });
    expect(result).toMatchObject({ success: false, code: "USAGE_ERROR" });
    expect(String(result.error)).toContain("durable job");
    expect(String(result.suggestion)).toContain("vibe job submit video.generate");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("declares the cost tier and MCP annotations", async () => {
    const tool = manifest.find((t) => t.name === "operation_execute");
    expect(tool).toMatchObject({ category: "operation", cost: "high", annotations: { readOnly: false, destructive: false, openWorld: true } });
    expect(manifest.find((t) => t.name === "capability_list")).toMatchObject({ category: "capability", cost: "free", annotations: { readOnly: true, openWorld: false } });
  });
});

describe("operation_validate and operation_estimate", () => {
  let stateRoot: string;
  let stateDir: string;

  beforeEach(() => {
    stateRoot = mkdtempSync(join(tmpdir(), "vibe-operation-mcp-state-"));
    stateDir = join(stateRoot, "runtime");
    vi.stubEnv("VIBEFRAME_RUNTIME_DIR", stateDir);
  });

  afterEach(() => {
    rmSync(stateRoot, { recursive: true, force: true });
  });

  it("validates a mock image request without drawing it, and estimates it at exactly zero", async () => {
    const params = { provider: "mock", prompt: "mcp validate", width: 32, height: 16, output: "never.png" };
    const validated = await call("operation_validate", { operation: "image.generate", params });
    expect(validated).toMatchObject({
      success: true,
      valid: true,
      operation: "image.generate",
      provider: "mock",
      location: "local",
      decision: { outcome: "allowed" },
      estimate: { status: "estimated", usd: "0.00" },
    });
    const estimated = await call("operation_estimate", { operation: "media.resize", params: { input: "missing.png", width: 8, height: 8, output: "small.png" } });
    expect(estimated).toMatchObject({ success: true, operation: "media.resize", estimate: { status: "estimated", usd: "0.00" }, refusal: null });
    expect(readdirSync(cwd)).toEqual([]);
    expect(existsSync(stateDir)).toBe(false);
  });

  it("estimates a priced paid request from the catalog with no key and no request", async () => {
    const net = createFakeProviderNetwork();
    net.install();
    try {
      const estimated = await call("operation_estimate", { operation: "image.generate", params: { provider: "openai", prompt: "x", output: "card.png" } });
      expect(estimated).toMatchObject({ success: true, provider: "openai", location: "remote", estimate: { status: "estimated", basis: "catalog" } });
      expect((estimated.estimate as { usd: string }).usd).toMatch(/^\d+\.\d{2,6}$/);
      expect(net.requests).toHaveLength(0);
    } finally {
      net.uninstall();
    }
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("validate returns the refusal operation_execute returns under the policy; estimate reports it", async () => {
    const written = writePolicy(stateDir, { allowedOperations: ["media.inspect"] });
    if (!written.ok) throw new Error(written.failure.error);
    const request = { operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "denied.png" } };
    const validated = await call("operation_validate", request);
    const executed = await call("operation_execute", request);
    for (const result of [validated, executed]) {
      expect(result).toMatchObject({ success: false, code: "POLICY_DENIED", data: { rule: "allowed_operations" } });
    }
    expect(validated.error).toBe(executed.error);
    const estimated = await call("operation_estimate", request);
    expect(estimated).toMatchObject({ success: true, decision: null, refusal: { code: "POLICY_DENIED", data: { rule: "allowed_operations" } } });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("declares both tools free and read-only", () => {
    for (const name of ["operation_validate", "operation_estimate"]) {
      expect(manifest.find((t) => t.name === name), name).toMatchObject({ category: "operation", cost: "free", annotations: { readOnly: true, openWorld: false } });
    }
  });
});
