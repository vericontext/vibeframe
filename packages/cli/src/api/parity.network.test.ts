/**
 * One policy, one refusal, on the HTTP API too. With one policy in the
 * state directory, a disallowed provider, a disallowed model and a
 * disallowed operation are refused over HTTP (`POST /v1/jobs`) with
 * POLICY_DENIED and the same `data.rule` as the executor behind
 * `vibe job submit` (`executeJobSubmit`) and the MCP `job_submit` tool,
 * and a submission over the shared budget is refused with BUDGET_EXCEEDED
 * on all three. No job is created and nothing reaches the fake provider
 * network: the check lives in the runtime (the contract and the engine),
 * and every surface only passes the refusal through.
 */

import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultModel, listModels } from "@vibeframe/ai-providers";

import { estimateOperation } from "../execution/execute.js";
import { writePolicy } from "../policy/policy.js";
import { executeJobSubmit } from "../runtime/executors.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";

const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY", "ANTHROPIC_API_KEY"];

let api: ApiRuntime;
let cwd: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(async () => {
  for (const name of KEY_VARS) delete process.env[name];
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  api = await startApiRuntime({ prefix: "vibe-api-parity-" });
  cwd = join(api.root, "work");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The MCP tools take no state directory: they use the configured one.
  process.env.VIBEFRAME_RUNTIME_DIR = api.stateDir;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await api.stop();
  net.uninstall();
  process.env = { ...savedEnv };
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(api.stateDir, doc);
  if (!written.ok) throw new Error(written.failure.error);
}

interface Refusal {
  surface: string;
  status?: number;
  code: string | undefined;
  rule: unknown;
}

/** The refusal of one submission over HTTP, through the CLI executor, and through the MCP tool. */
async function refusals(operation: string, params: Record<string, unknown>): Promise<Refusal[]> {
  const out: Refusal[] = [];
  const http = await api.request("POST", "/v1/jobs", { body: { operation, params } });
  const error = (http.json as { error?: { code: string; data?: { rule?: unknown } } } | undefined)?.error;
  out.push({ surface: "http", status: http.status, code: error?.code, rule: error?.data?.rule });

  const cli = await executeJobSubmit({ operation, params, cwd, via: "cli", stateDir: api.stateDir });
  out.push(cli.success ? { surface: "executeJobSubmit", code: undefined, rule: undefined } : { surface: "executeJobSubmit", code: cli.failure.code, rule: cli.failure.data?.rule });

  const response = await buildMcpDispatcher(manifest)("job_submit", { operation, params });
  const mcp = JSON.parse(response.content[0].text) as { success?: boolean; code?: string; data?: { rule?: unknown } };
  out.push({ surface: "job_submit", code: mcp.code, rule: mcp.data?.rule });
  return out;
}

function expectSame(found: Refusal[], code: string, rule: unknown, status: number): void {
  expect(found.map(({ surface, code: c, rule: r }) => ({ surface, code: c, rule: r }))).toEqual(
    ["http", "executeJobSubmit", "job_submit"].map((surface) => ({ surface, code, rule })),
  );
  expect(found[0].status).toBe(status);
  expect(net.requests).toHaveLength(0);
  expect(api.runtime.store.listJobs()).toEqual([]);
  expect(readdirSync(cwd)).toEqual([]);
}

const openaiImage = { provider: "openai", prompt: "a title card", output: "card.png" };

describe("POLICY_DENIED parity over HTTP, the CLI executor and MCP", () => {
  it("refuses a disallowed provider with rule allowed_providers on all three", async () => {
    setPolicy({ allowedProviders: ["mock"] });
    expectSame(await refusals("image.generate", openaiImage), "POLICY_DENIED", "allowed_providers", 403);
  });

  it("refuses a disallowed model with rule allowed_models on all three", async () => {
    const used = defaultModel("openai", "image").id;
    const other = listModels({ provider: "openai", kind: "image" }).find((model) => model.id !== used);
    setPolicy({ allowedModels: [other?.id ?? `not-${used}`] });
    expectSame(await refusals("image.generate", openaiImage), "POLICY_DENIED", "allowed_models", 403);
  });

  it("refuses a disallowed operation with rule allowed_operations on all three", async () => {
    setPolicy({ allowedOperations: ["media.inspect"] });
    expectSame(await refusals("image.generate", { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" }), "POLICY_DENIED", "allowed_operations", 403);
  });
});

describe("BUDGET_EXCEEDED parity over HTTP, the CLI executor and MCP", () => {
  it("refuses a submission over the shared budget on all three, sending nothing", async () => {
    process.env.XAI_API_KEY = "test-xai";
    const grok = { provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" };
    const estimated = await estimateOperation({ operation: "video.generate", params: grok }, { cwd, via: "cli", stateDir: api.stateDir });
    if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
    expect(Number(estimated.estimate.estimate.usd)).toBeGreaterThan(0.01);
    setPolicy({ maxSpendUsd: "0.01" });
    const found = await refusals("video.generate", grok);
    expect(found.map((r) => r.code)).toEqual(["BUDGET_EXCEEDED", "BUDGET_EXCEEDED", "BUDGET_EXCEEDED"]);
    expect(found[0].status).toBe(402);
    expect(net.requests).toHaveLength(0);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });
});
