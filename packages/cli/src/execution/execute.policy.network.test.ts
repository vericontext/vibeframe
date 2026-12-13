/**
 * The execution policy is enforced in the contract's one prepare step,
 * before any key is resolved, any path is checked or any provider is
 * called. Every case here runs with no API key set on the fake provider
 * network: each refusal carries a structured code (and `data.rule` for
 * POLICY_DENIED), the network sees zero requests, no output file appears,
 * and `validateOperation` returns the identical refusal.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultModel, listModels } from "@vibeframe/ai-providers";

vi.mock("../commands/_shared/image-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/_shared/image-cost.js")>();
  return { ...actual, catalogImageCostUsd: vi.fn(actual.catalogImageCostUsd) };
});

import { catalogImageCostUsd } from "../commands/_shared/image-cost.js";
import type { StructuredError } from "../commands/output.js";
import { policyPath } from "../jobs/paths.js";
import { formatUsd, fromEstimatorUsd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import type { ExecutionContext, ExecutionRequest, ReceiptCost } from "./contract.js";
import { estimateOperation, executeOperation, prepareOperation, receiptAccounting, validateOperation } from "./execute.js";

let cwd: string;
let stateDir: string;
let ctx: ExecutionContext;
let net: FakeProviderNetwork;

const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY"];

beforeEach(() => {
  for (const name of KEY_VARS) delete process.env[name];
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-policy-"));
  stateDir = join(mkdtempSync(join(tmpdir(), "vibe-exec-policy-state-")), "runtime");
  ctx = { cwd, via: "cli", stateDir };
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  vi.mocked(catalogImageCostUsd).mockClear();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(join(stateDir, ".."), { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

const openaiImage: ExecutionRequest = { operation: "image.generate", params: { provider: "openai", prompt: "a title card", output: "card.png" } };
const grokVideo: ExecutionRequest = { operation: "video.generate", params: { provider: "grok", prompt: "a paper boat", output: "boat.mp4" } };

/** The refusal of `executeOperation`, after asserting nothing reached the network or the disk. */
async function refusedByExecute(request: ExecutionRequest): Promise<StructuredError> {
  const result = await executeOperation(request, ctx);
  if (result.ok) throw new Error(`expected a refusal, got a ${result.receipt.status} receipt`);
  expectNothingHappened();
  return result.failure;
}

/** The refusal of `validateOperation`, after asserting nothing reached the network or the disk. */
async function refusedByValidate(request: ExecutionRequest): Promise<StructuredError> {
  const result = await validateOperation(request, ctx);
  if (result.ok) throw new Error("expected validate to refuse");
  expectNothingHappened();
  return result.failure;
}

/** The refusal of `prepareOperation` (the job submit path), after asserting nothing reached the network or the disk. */
async function refusedByPrepare(request: ExecutionRequest): Promise<StructuredError> {
  const result = await prepareOperation(request, ctx);
  if (result.ok) throw new Error("expected prepare to refuse");
  expectNothingHappened();
  return result.failure;
}

function expectNothingHappened(): void {
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd)).toEqual([]);
}

/** Execute and validate refuse a sync request with the same code and rule. */
async function expectSameRefusal(request: ExecutionRequest, code: string, rule?: string): Promise<StructuredError> {
  const executed = await refusedByExecute(request);
  const validated = await refusedByValidate(request);
  expect(executed.code).toBe(code);
  expect(validated.code).toBe(code);
  expect(executed.data?.rule).toBe(rule);
  expect(validated.data?.rule).toBe(rule);
  return executed;
}

describe("policy refusals before any provider request, with no API key", () => {
  it("refuses a disallowed provider with POLICY_DENIED rule allowed_providers", async () => {
    setPolicy({ allowedProviders: ["mock", "gemini"] });
    const failure = await expectSameRefusal(openaiImage, "POLICY_DENIED", "allowed_providers");
    expect(failure.data).toMatchObject({ provider: "openai", allowed: ["mock", "gemini"] });
  });

  it("refuses a disallowed model with POLICY_DENIED rule allowed_models", async () => {
    const other = listModels({ provider: "openai", kind: "image" }).find((m) => m.id !== defaultModel("openai", "image").id);
    setPolicy({ allowedModels: [other?.id ?? "some-other-model"] });
    const failure = await expectSameRefusal(openaiImage, "POLICY_DENIED", "allowed_models");
    expect(failure.data).toMatchObject({ provider: "openai", model: defaultModel("openai", "image").id });
  });

  it("refuses a disallowed operation with POLICY_DENIED rule allowed_operations", async () => {
    setPolicy({ allowedOperations: ["media.inspect", "media.resize"] });
    await expectSameRefusal(openaiImage, "POLICY_DENIED", "allowed_operations");
    await expectSameRefusal({ operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" } }, "POLICY_DENIED", "allowed_operations");
  });

  it("refuses remote image.generate under a local-only policy with rule local_only", async () => {
    setPolicy({ localOnly: true });
    await expectSameRefusal(openaiImage, "POLICY_DENIED", "local_only");
  });

  it("refuses remote video.generate under a local-only policy with rule local_only, on the job path and in validate", async () => {
    setPolicy({ localOnly: true });
    const prepared = await refusedByPrepare(grokVideo);
    const validated = await refusedByValidate(grokVideo);
    expect(prepared.code).toBe("POLICY_DENIED");
    expect(prepared.data?.rule).toBe("local_only");
    expect(validated.code).toBe(prepared.code);
    expect(validated.data?.rule).toBe(prepared.data?.rule);
  });

  it("refuses an unpriced request with POLICY_DENIED rule unknown_cost, and estimate reports it as unknown", async () => {
    setPolicy({ unknownCost: "deny" });
    vi.mocked(catalogImageCostUsd).mockReturnValue(undefined);
    try {
      await expectSameRefusal(openaiImage, "POLICY_DENIED", "unknown_cost");
      const estimated = await estimateOperation(openaiImage, ctx);
      if (!estimated.ok) throw new Error(`expected an estimate, got ${estimated.failure.code}`);
      expect(estimated.estimate.estimate.status).toBe("unknown");
      expect(estimated.estimate.estimate).not.toHaveProperty("usd");
      expect(estimated.estimate.decision).toBeNull();
      expect(estimated.estimate.refusal?.code).toBe("POLICY_DENIED");
      expect(estimated.estimate.refusal?.data?.rule).toBe("unknown_cost");
      expectNothingHappened();
    } finally {
      const actual = await vi.importActual<typeof import("../commands/_shared/image-cost.js")>("../commands/_shared/image-cost.js");
      vi.mocked(catalogImageCostUsd).mockImplementation(actual.catalogImageCostUsd);
    }
  });

  it("refuses paid sync work under a shared spend limit with rule budget_requires_job, pointing at job submit", async () => {
    setPolicy({ maxSpendUsd: "10.00" });
    const failure = await expectSameRefusal(openaiImage, "POLICY_DENIED", "budget_requires_job");
    expect(failure.suggestion).toContain("vibe job submit");
  });

  it("refuses a sync request over the approval threshold with APPROVAL_REQUIRED, pointing at job submit", async () => {
    setPolicy({ approvalThresholdUsd: "0.000001" });
    const failure = await expectSameRefusal(openaiImage, "APPROVAL_REQUIRED");
    expect(failure.suggestion).toContain("vibe job submit");
    expect(failure.data).toMatchObject({ operation: "image.generate", provider: "openai" });
  });

  it("refuses an attempt beyond the maximum with rule max_attempts", async () => {
    setPolicy({ maxAttempts: 1 });
    ctx = { ...ctx, attempts: 2 };
    await expectSameRefusal(openaiImage, "POLICY_DENIED", "max_attempts");
  });

  it("refuses paid work with POLICY_INVALID when the policy file is malformed, and still runs the mock provider", async () => {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(policyPath(stateDir), "{ not json", { mode: 0o600 });
    chmodSync(policyPath(stateDir), 0o600);
    await expectSameRefusal(openaiImage, "POLICY_INVALID");

    const mock = await executeOperation({ operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" } }, ctx);
    if (!mock.ok) throw new Error(`expected a receipt, got ${mock.failure.code}`);
    expect(mock.receipt.status).toBe("completed");
    expect(mock.receipt.accounting?.policy).toEqual({ outcome: "allowed", rules: [] });
    expect(net.requests).toHaveLength(0);
  });
});

describe("with the policy allowing the request", () => {
  it("passes the policy and stops at the missing key, still before any request", async () => {
    setPolicy({ allowedProviders: ["openai"], allowedOperations: ["image.generate"] });
    const result = await executeOperation(openaiImage, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.code).not.toMatch(/^POLICY_|^APPROVAL_/);
    expect(net.requests).toHaveLength(0);
    expect(existsSync(join(cwd, "card.png"))).toBe(false);
  });

  it("validates an allowed mock request with its decision and a zero estimate, and writes nothing", async () => {
    setPolicy({ allowedProviders: ["mock"], maxSpendUsd: "1.00" });
    const result = await validateOperation({ operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "m.png" } }, ctx);
    if (!result.ok) throw new Error(`expected validation, got ${result.failure.code}`);
    expect(result.validated).toEqual({
      operation: "image.generate",
      provider: "mock",
      model: null,
      location: "local",
      executionMode: "sync",
      decision: { outcome: "allowed", rules: ["allowed_providers"] },
      estimate: { status: "estimated", usd: "0.00", basis: "none", source: "mock:mock" },
      routing: expect.objectContaining({ policy: "explicit", winner: { provider: "mock", model: null, location: "local" } }),
    });
    expectNothingHappened();
  });
});

describe("receipt accounting", () => {
  it("records a paid image priced at the catalog estimate as committed, beside the unchanged float cost", async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    setPolicy({ allowedProviders: ["openai"] });
    const result = await executeOperation(openaiImage, ctx);
    if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
    const receipt = result.receipt;
    expect(receipt.status).toBe("completed");
    expect(receipt.cost).toMatchObject({ basis: "estimate", verified: false });
    expect(receipt.accounting).toEqual({
      policy: { outcome: "allowed", rules: ["allowed_providers"] },
      reservation: null,
      cost: { status: "committed", usd: formatUsd(fromEstimatorUsd(receipt.cost.usd)), basis: "estimate" },
    });
  });

  it("maps each cost basis to its status, with no amount for a tier upper bound", () => {
    const decision = { outcome: "allowed" as const, rules: [] };
    const cost = (basis: ReceiptCost["basis"], usd: number): ReceiptCost => ({ usd, currency: "USD", basis, verified: basis === "reported" || basis === "metered" });
    expect(receiptAccounting(decision, null, cost("none", 0)).cost).toEqual({ status: "confirmed", usd: "0.00", basis: "none" });
    expect(receiptAccounting(decision, null, cost("reported", 0.3)).cost).toEqual({ status: "confirmed", usd: "0.30", basis: "reported" });
    expect(receiptAccounting(decision, null, cost("metered", 0.0125)).cost).toEqual({ status: "confirmed", usd: "0.0125", basis: "metered" });
    expect(receiptAccounting(decision, null, cost("estimate", 0.04)).cost).toEqual({ status: "committed", usd: "0.04", basis: "estimate" });
    expect(receiptAccounting(decision, null, cost("upper-bound", 0.2)).cost).toEqual({ status: "unknown", basis: "upper-bound" });
  });
});
