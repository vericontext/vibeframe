/**
 * One policy, one refusal, on every surface. With no API key set and the
 * fake provider network installed, a disallowed provider, a disallowed
 * model and a disallowed operation are each refused with POLICY_DENIED and
 * the same `data.rule` by:
 *
 * - the direct execute path (`executeOperation`) and engine submit,
 * - the executor behind `vibe job submit` (`executeJobSubmit`) against an
 *   in-process runtime,
 * - the MCP tools operation_execute, job_submit, and operation_validate.
 *
 * Nothing reaches the network, no file is written, and no job is created.
 * The check lives in the contract (`prepareOperation`); the surfaces only
 * pass the refusal through.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultModel, listModels } from "@vibeframe/ai-providers";

import { executeOperation } from "../execution/execute.js";
import type { ExecutionRequest } from "../execution/contract.js";
import { writePolicy } from "../policy/policy.js";
import { executeJobSubmit } from "../runtime/executors.js";
import { startRuntime, type RuntimeHandle } from "../runtime/runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";

const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY", "ANTHROPIC_API_KEY"];

let root: string;
let cwd: string;
let stateDir: string;
let net: FakeProviderNetwork;
let runtime: RuntimeHandle;
const savedEnv = { ...process.env };

beforeEach(async () => {
  for (const name of KEY_VARS) delete process.env[name];
  root = mkdtempSync(join(tmpdir(), "vibe-policy-parity-"));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The MCP tools take no state directory: they use the configured one.
  process.env.VIBEFRAME_RUNTIME_DIR = stateDir;
  net = createFakeProviderNetwork();
  net.install();
  runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
});

afterEach(async () => {
  await runtime.stop();
  net.uninstall();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(written.failure.error);
}

async function callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const dispatch = buildMcpDispatcher(manifest);
  const response = await dispatch(name, args);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

interface Refusal {
  surface: string;
  success?: boolean;
  code: string | undefined;
  rule: unknown;
}

/** The refusal of `request` on every surface, in the same shape. */
async function refusals(request: ExecutionRequest): Promise<Refusal[]> {
  const out: Refusal[] = [];

  const direct = await executeOperation(request, { cwd, via: "cli", stateDir });
  out.push(direct.ok ? { surface: "executeOperation", success: true, code: undefined, rule: undefined } : { surface: "executeOperation", code: direct.failure.code, rule: direct.failure.data?.rule });

  const engine = await runtime.engine.submit({ operation: request.operation, params: request.params, cwd, via: "cli" });
  out.push(engine.ok ? { surface: "engine.submit", success: true, code: undefined, rule: undefined } : { surface: "engine.submit", code: engine.failure.code, rule: engine.failure.data?.rule });

  const cli = await executeJobSubmit({ operation: request.operation, params: request.params, cwd, via: "cli", stateDir });
  out.push(cli.success ? { surface: "executeJobSubmit", success: true, code: undefined, rule: undefined } : { surface: "executeJobSubmit", code: cli.failure.code, rule: cli.failure.data?.rule });

  for (const tool of ["operation_execute", "job_submit", "operation_validate"]) {
    const result = await callTool(tool, { operation: request.operation, params: request.params });
    out.push({ surface: tool, success: result.success as boolean, code: result.code as string | undefined, rule: (result.data as { rule?: unknown } | undefined)?.rule });
  }
  return out;
}

function expectSameRefusal(found: Refusal[], rule: string): void {
  const expected = ["executeOperation", "engine.submit", "executeJobSubmit", "operation_execute", "job_submit", "operation_validate"].map((surface) => ({
    surface,
    code: "POLICY_DENIED",
    rule,
  }));
  expect(found.map(({ surface, code, rule: r }) => ({ surface, code, rule: r }))).toEqual(expected);
  // Nothing reached a provider, nothing was written, and no job was created.
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd)).toEqual([]);
  expect(runtime.store.listJobs()).toEqual([]);
}

const openaiImage: ExecutionRequest = { operation: "image.generate", params: { provider: "openai", prompt: "a title card", output: "card.png" } };

describe("AC-2: the same POLICY_DENIED refusal on the direct, CLI, and MCP surfaces", () => {
  it("refuses a disallowed provider with rule allowed_providers everywhere, with no key and no request", async () => {
    setPolicy({ allowedProviders: ["mock"] });
    expectSameRefusal(await refusals(openaiImage), "allowed_providers");
  });

  it("refuses a disallowed model with rule allowed_models everywhere, with no key and no request", async () => {
    const used = defaultModel("openai", "image").id;
    const other = listModels({ provider: "openai", kind: "image" }).find((model) => model.id !== used);
    setPolicy({ allowedModels: [other?.id ?? `not-${used}`] });
    expectSameRefusal(await refusals(openaiImage), "allowed_models");
  });

  it("refuses a disallowed operation with rule allowed_operations everywhere, with no key and no request", async () => {
    setPolicy({ allowedOperations: ["media.inspect", "media.resize"] });
    expectSameRefusal(await refusals(openaiImage), "allowed_operations");
    const mockImage: ExecutionRequest = { operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" } };
    expectSameRefusal(await refusals(mockImage), "allowed_operations");
  });

  it("with no policy, the same kind of mock request runs on the direct path", async () => {
    const result = await executeOperation({ operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" } }, { cwd, via: "cli", stateDir });
    expect(result.ok && result.receipt.status).toBe("completed");
    expect(net.requests).toHaveLength(0);
  });
});
