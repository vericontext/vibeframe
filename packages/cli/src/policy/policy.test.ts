/**
 * The execution policy: the document schema, reading and writing
 * `<stateDir>/policy.json`, and the one decision function.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { policyPath } from "../jobs/paths.js";
import type { CostEstimate } from "./accounting.js";
import { evaluatePolicy, loadPolicy, unknownCostMode, writePolicy, type ExecutionPolicy, type PolicyRequest } from "./policy.js";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "vibe-policy-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const priced = (usd: string): CostEstimate => ({ status: "estimated", usd, basis: "catalog", source: "test" });
const unknown: CostEstimate = { status: "unknown", basis: "none", source: "test" };
const zero: CostEstimate = { status: "estimated", usd: "0.00", basis: "local", source: "test" };

const remoteImage = (overrides: Partial<PolicyRequest> = {}): PolicyRequest => ({
  operation: "image.generate",
  provider: "openai",
  model: "gpt-image-test",
  location: "remote",
  mock: false,
  estimate: priced("0.04"),
  ...overrides,
});

const mockImage: PolicyRequest = {
  operation: "image.generate",
  provider: "mock",
  model: null,
  location: "local",
  mock: true,
  estimate: zero,
};

const localResize: PolicyRequest = {
  operation: "media.resize",
  provider: null,
  model: null,
  location: "local",
  mock: false,
  estimate: zero,
};

function denialRule(policy: ExecutionPolicy | null, request: PolicyRequest): unknown {
  const result = evaluatePolicy(policy, request);
  if (result.ok) return `allowed:${result.decision.outcome}`;
  expect(result.failure.code).toBe("POLICY_DENIED");
  expect(result.failure.retryable).toBe(false);
  return result.failure.data?.rule;
}

function outcome(policy: ExecutionPolicy | null, request: PolicyRequest): string {
  const result = evaluatePolicy(policy, request);
  if (!result.ok) throw new Error(`denied: ${String(result.failure.data?.rule)}`);
  return result.decision.outcome;
}

describe("evaluatePolicy", () => {
  it("allows everything when no policy is configured", () => {
    const result = evaluatePolicy(null, remoteImage({ estimate: unknown }));
    expect(result).toEqual({ ok: true, decision: { outcome: "allowed", rules: [] } });
  });

  it("refuses an operation outside allowedOperations with rule allowed_operations", () => {
    const policy: ExecutionPolicy = { allowedOperations: ["media.resize"] };
    expect(denialRule(policy, remoteImage())).toBe("allowed_operations");
    expect(outcome(policy, localResize)).toBe("allowed");
  });

  it("refuses a provider outside allowedProviders with rule allowed_providers, including the mock", () => {
    const policy: ExecutionPolicy = { allowedProviders: ["gemini"] };
    expect(denialRule(policy, remoteImage())).toBe("allowed_providers");
    expect(denialRule(policy, mockImage)).toBe("allowed_providers");
    expect(outcome(policy, remoteImage({ provider: "gemini" }))).toBe("allowed");
    // An operation without a provider is not subject to the provider rule.
    expect(outcome(policy, localResize)).toBe("allowed");
  });

  it("refuses a model outside allowedModels with rule allowed_models", () => {
    const policy: ExecutionPolicy = { allowedModels: ["some-other-model"] };
    expect(denialRule(policy, remoteImage())).toBe("allowed_models");
    expect(outcome(policy, remoteImage({ model: "some-other-model" }))).toBe("allowed");
    // A remote request whose model is unresolved fails closed.
    expect(denialRule(policy, remoteImage({ model: null }))).toBe("allowed_models");
    // Local work and the mock have no model and are not subject to the rule.
    expect(outcome(policy, mockImage)).toBe("allowed");
    expect(outcome(policy, localResize)).toBe("allowed");
  });

  it("refuses remote work under localOnly with rule local_only and allows local work and the mock", () => {
    const policy: ExecutionPolicy = { localOnly: true };
    expect(denialRule(policy, remoteImage())).toBe("local_only");
    expect(denialRule(policy, remoteImage({ operation: "video.generate", provider: "runway" }))).toBe("local_only");
    expect(outcome(policy, localResize)).toBe("allowed");
    expect(outcome(policy, { ...localResize, operation: "media.thumbnail" })).toBe("allowed");
    expect(outcome(policy, { ...localResize, operation: "media.inspect" })).toBe("allowed");
    expect(outcome(policy, mockImage)).toBe("allowed");
  });

  it("refuses an attempt beyond maxAttempts with rule max_attempts", () => {
    const policy: ExecutionPolicy = { maxAttempts: 2 };
    expect(outcome(policy, remoteImage({ attempts: 1 }))).toBe("allowed");
    expect(outcome(policy, remoteImage({ attempts: 2 }))).toBe("allowed");
    expect(denialRule(policy, remoteImage({ attempts: 3 }))).toBe("max_attempts");
    // Not counting attempts leaves the rule out.
    expect(outcome(policy, remoteImage())).toBe("allowed");
  });

  it("denies unknown cost by default under a spend limit, with rule unknown_cost", () => {
    const policy: ExecutionPolicy = { maxSpendUsd: "10.00" };
    expect(unknownCostMode(policy)).toBe("deny");
    expect(denialRule(policy, remoteImage({ estimate: unknown }))).toBe("unknown_cost");
    expect(outcome(policy, remoteImage())).toBe("allowed");
  });

  it("allows unknown cost by default without a spend limit", () => {
    const policy: ExecutionPolicy = { localOnly: false };
    expect(unknownCostMode(policy)).toBe("allow");
    expect(outcome(policy, remoteImage({ estimate: unknown }))).toBe("allowed");
  });

  it("follows an explicit unknownCost setting", () => {
    expect(denialRule({ unknownCost: "deny" }, remoteImage({ estimate: unknown }))).toBe("unknown_cost");
    expect(outcome({ unknownCost: "approve" }, remoteImage({ estimate: unknown }))).toBe("approval_required");
    expect(outcome({ unknownCost: "allow", maxSpendUsd: "1" }, remoteImage({ estimate: unknown }))).toBe("allowed");
  });

  it("treats an estimate without an amount, or with an unreadable one, as unknown", () => {
    const policy: ExecutionPolicy = { unknownCost: "deny" };
    expect(denialRule(policy, remoteImage({ estimate: { status: "estimated", basis: "catalog", source: "test" } }))).toBe("unknown_cost");
    expect(denialRule(policy, remoteImage({ estimate: priced("1e-3") }))).toBe("unknown_cost");
  });

  it("requires approval strictly above approvalThresholdUsd", () => {
    const policy: ExecutionPolicy = { approvalThresholdUsd: "0.50" };
    expect(outcome(policy, remoteImage({ estimate: priced("0.50") }))).toBe("allowed");
    expect(outcome(policy, remoteImage({ estimate: priced("0.500001") }))).toBe("approval_required");
  });

  it("counts local work and the mock as exactly zero cost whatever the estimate says", () => {
    const policy: ExecutionPolicy = { maxSpendUsd: "1", unknownCost: "deny", approvalThresholdUsd: "0" };
    expect(outcome(policy, { ...localResize, estimate: unknown })).toBe("allowed");
    expect(outcome(policy, { ...mockImage, estimate: priced("5") })).toBe("allowed");
  });

  it("records the rules it evaluated, in order", () => {
    const policy: ExecutionPolicy = {
      allowedOperations: ["image.generate"],
      allowedProviders: ["openai"],
      allowedModels: ["gpt-image-test"],
      localOnly: false,
      maxAttempts: 3,
      maxSpendUsd: "5",
      approvalThresholdUsd: "1",
    };
    const result = evaluatePolicy(policy, remoteImage({ attempts: 1 }));
    expect(result).toEqual({
      ok: true,
      decision: {
        outcome: "allowed",
        // localOnly: false restricts nothing, so local_only is not evaluated.
        rules: ["allowed_operations", "allowed_providers", "allowed_models", "max_attempts", "approval_threshold"],
      },
    });
  });

  it("carries the request in the denial data", () => {
    const result = evaluatePolicy({ allowedProviders: ["gemini"] }, remoteImage());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.data).toMatchObject({ rule: "allowed_providers", operation: "image.generate", provider: "openai", allowed: ["gemini"] });
    expect(result.failure.exitCode).toBe(1);
  });
});

describe("loadPolicy", () => {
  it("returns null (no restrictions) when the state directory does not exist", () => {
    expect(loadPolicy(join(scratch, "missing"))).toEqual({ ok: true, policy: null });
  });

  it("returns null when the directory has no policy file", () => {
    expect(loadPolicy(scratch)).toEqual({ ok: true, policy: null });
  });

  it("reads a valid policy", () => {
    writeFileSync(policyPath(scratch), JSON.stringify({ maxSpendUsd: "2.50", localOnly: true }), { mode: 0o600 });
    expect(loadPolicy(scratch)).toEqual({ ok: true, policy: { maxSpendUsd: "2.50", localOnly: true } });
  });

  it.each([
    ["malformed JSON", "{ not json"],
    ["an unknown key", JSON.stringify({ maxSpend: "1" })],
    ["a float spend limit", JSON.stringify({ maxSpendUsd: 1.5 })],
    ["a negative spend limit", JSON.stringify({ maxSpendUsd: "-1" })],
    ["too many decimals", JSON.stringify({ approvalThresholdUsd: "0.0000001" })],
    ["an unknown operation", JSON.stringify({ allowedOperations: ["video.teleport"] })],
    ["a bad unknownCost", JSON.stringify({ unknownCost: "maybe" })],
    ["zero attempts", JSON.stringify({ maxAttempts: 0 })],
    ["a non-object document", JSON.stringify(["localOnly"])],
  ])("fails closed with POLICY_INVALID on %s", (_label, content) => {
    writeFileSync(policyPath(scratch), content, { mode: 0o600 });
    const result = loadPolicy(scratch);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("POLICY_INVALID");
    expect(result.failure.retryable).toBe(false);
    expect(result.failure.exitCode).toBe(2);
    expect(result.failure.data?.path).toBe(policyPath(scratch));
  });

  it("fails closed when the policy path is a symlink", () => {
    const target = join(scratch, "elsewhere.json");
    writeFileSync(target, "{}", { mode: 0o600 });
    symlinkSync(target, policyPath(scratch));
    const result = loadPolicy(scratch);
    expect(result.ok ? "ok" : result.failure.code).toBe("POLICY_INVALID");
  });

  it("fails closed when the policy path is a directory", () => {
    mkdirSync(policyPath(scratch));
    const result = loadPolicy(scratch);
    expect(result.ok ? "ok" : result.failure.code).toBe("POLICY_INVALID");
  });

  it("fails closed when others can write the policy file", () => {
    writeFileSync(policyPath(scratch), "{}", { mode: 0o600 });
    chmodSync(policyPath(scratch), 0o666);
    const result = loadPolicy(scratch);
    expect(result.ok ? "ok" : result.failure.code).toBe("POLICY_INVALID");
  });

  it("refuses a state directory others can write, without repairing it", () => {
    chmodSync(scratch, 0o777);
    const result = loadPolicy(scratch);
    expect(result.ok ? "ok" : result.failure.code).toBe("STATE_DIR_UNSAFE");
    expect(statSync(scratch).mode & 0o777).toBe(0o777);
    chmodSync(scratch, 0o700);
  });
});

describe("writePolicy", () => {
  it("writes the policy at mode 0600 in a 0700 directory it creates, and reads back the same document", () => {
    const stateDir = join(scratch, "runtime");
    const doc: ExecutionPolicy = { maxSpendUsd: "10.00", approvalThresholdUsd: "1.00", allowedOperations: ["media.resize"] };
    const written = writePolicy(stateDir, doc);
    expect(written).toEqual({ ok: true, policy: doc, path: policyPath(stateDir) });
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(policyPath(stateDir)).mode & 0o777).toBe(0o600);
    expect(loadPolicy(stateDir)).toEqual({ ok: true, policy: doc });
    // No temp file is left beside it.
    expect(readdirSync(stateDir)).toEqual(["policy.json"]);
  });

  it("replaces an existing policy", () => {
    expect(writePolicy(scratch, { localOnly: true }).ok).toBe(true);
    expect(writePolicy(scratch, { maxAttempts: 2 }).ok).toBe(true);
    expect(loadPolicy(scratch)).toEqual({ ok: true, policy: { maxAttempts: 2 } });
  });

  it("refuses an invalid document with POLICY_INVALID and writes nothing", () => {
    const stateDir = join(scratch, "runtime");
    const result = writePolicy(stateDir, { maxSpendUsd: "1e3", surprise: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.code).toBe("POLICY_INVALID");
    expect(result.failure.data?.issues).toEqual(expect.arrayContaining([expect.stringContaining("maxSpendUsd")]));
    expect(existsSync(stateDir)).toBe(false);
  });
});
