/**
 * capability_list and operation_execute through the MCP dispatcher: the
 * same capability data as listCapabilities(), a receipt for a mock image
 * run, and a structured failure (success false, nothing written) for an
 * unknown operation and for an unknown parameter.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VIDEO_GENERATOR_PROVIDERS } from "@vibeframe/ai-providers";

import { VIDEO_PROVIDER_ENV } from "../../commands/_shared/video-jobs.js";
import { CONTRACT_VERSION, listCapabilities } from "../../execution/index.js";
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
