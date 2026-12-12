/**
 * image.generate through the contract with a real image adapter, over the
 * real request and file-write path (only `fetch` is faked). The take
 * mechanism records the generation once; the receipt names the provider,
 * the catalog model, and the take, and copies the take's cost.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultModel, findModel } from "@vibeframe/ai-providers";

import { FAKE_PNG, createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { globalTakeStore, ledgerPath, type LedgerEntry, type Take } from "../takes/take.js";
import type { ExecutionResult, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";

let cwd: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-net-"));
  for (const key of ["GOOGLE_API_KEY", "XAI_API_KEY"]) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-openai";
  delete process.env.VIBE_TAKES;
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(cwd, { recursive: true, force: true });
});

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

function ledgerEntries(): LedgerEntry[] {
  if (!existsSync(ledgerPath())) return [];
  return readFileSync(ledgerPath(), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerEntry);
}

describe("image.generate with a real adapter", () => {
  it("returns a receipt linked to the one take and ledger line the generation wrote", async () => {
    const before = ledgerEntries().length;
    const receipt = receiptOf(
      await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "a title card", output: "card.png" } }, { cwd, via: "cli" }),
    );

    expect(receipt.status).toBe("completed");
    expect(receipt.provider).toBe("openai");
    expect(receipt.model).toBe(defaultModel("openai", "image").id);
    expect(receipt.model).toBe(findModel("openai", "image")?.id);
    expect(receipt.cost.usd).toBeGreaterThan(0);
    expect(receipt.cost).toMatchObject({ currency: "USD", basis: "estimate", verified: false });
    expect(receipt.takeId).toMatch(/^take_[0-9a-z]+_[0-9a-f]{8}$/);
    expect(receipt.outputs).toHaveLength(1);
    expect(receipt.outputs[0]).toMatchObject({ path: join(cwd, "card.png"), bytes: FAKE_PNG.length, mimeType: "image/png" });

    const takePath = join(globalTakeStore().dir, `${receipt.takeId}.json`);
    expect(existsSync(takePath)).toBe(true);
    const take = JSON.parse(readFileSync(takePath, "utf-8")) as Take;
    expect(take).toMatchObject({ kind: "image", operation: "generate", provider: "openai", model: receipt.model, origin: { via: "cli", command: "operation execute", cwd } });
    expect(take.cost.usd).toBe(receipt.cost.usd);
    expect(take.cost.basis).toBe(receipt.cost.basis);
    expect(take.outputs[0].sha256).toBe(receipt.outputs[0].hash.value);

    const added = ledgerEntries().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ takeId: receipt.takeId, provider: "openai", model: receipt.model, usd: receipt.cost.usd, basis: receipt.cost.basis });

    // One cost summary and a take link; no usage records or credentials.
    expect(Object.keys(receipt.cost).sort()).toEqual(["basis", "currency", "usd", "verified"]);
    expect(JSON.stringify(receipt)).not.toContain("test-openai");
    expect(net.requests.length).toBeGreaterThan(0);
    expect(net.requests.every((req) => req.host === "api.openai.com")).toBe(true);
  });

  it("records the MCP surface on the take", async () => {
    const receipt = receiptOf(
      await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "x.png" } }, { cwd, via: "mcp" }),
    );
    const take = JSON.parse(readFileSync(join(globalTakeStore().dir, `${receipt.takeId}.json`), "utf-8")) as Take;
    expect(take.origin).toMatchObject({ via: "mcp", command: "operation_execute" });
  });

  it("fails technical validation when the image is not the size asked for", async () => {
    const receipt = receiptOf(
      await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", size: "1024x1024", output: "big.png" } }, { cwd, via: "cli" }),
    );
    expect(receipt.status).toBe("failed");
    expect(receipt.error?.code).toBe("VALIDATION_FAILED");
    expect(receipt.validation.technical.status).toBe("failed");
    expect(receipt.validation.technical.checks.find((c) => c.name === "dimensions")).toMatchObject({ status: "failed", expected: "1024x1024", actual: "1x1" });
    // The provider was paid, so the take is still linked.
    expect(receipt.takeId).toBeDefined();
  });

  it("falls back to the catalog estimate when takes are off", async () => {
    process.env.VIBE_TAKES = "off";
    const before = ledgerEntries().length;
    const receipt = receiptOf(
      await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "x.png" } }, { cwd, via: "cli" }),
    );
    expect(receipt.status).toBe("completed");
    expect(receipt.takeId).toBeUndefined();
    expect(receipt.cost.usd).toBeGreaterThan(0);
    expect(receipt.cost).toMatchObject({ basis: "estimate", verified: false });
    expect(ledgerEntries()).toHaveLength(before);
  });
});
