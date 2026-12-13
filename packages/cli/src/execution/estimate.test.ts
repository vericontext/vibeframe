/**
 * The estimate entry point prices a request from the model catalog only:
 * exactly zero for local operations and the mock provider, the catalog
 * figure as a decimal string for a priced paid request, and `unknown` with
 * no amount when the catalog has no price. Estimating resolves no key,
 * checks no path, writes nothing and calls no provider.
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultModel, findModel } from "@vibeframe/ai-providers";

vi.mock("../commands/_shared/image-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/_shared/image-cost.js")>();
  return { ...actual, catalogImageCostUsd: vi.fn(actual.catalogImageCostUsd) };
});

import { catalogImageCostUsd } from "../commands/_shared/image-cost.js";
import { expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import { formatUsd, fromEstimatorUsd, isUsdString } from "../policy/money.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { getCapability } from "./capabilities.js";
import type { CapabilityDescriptor } from "./contract.js";
import { estimateFor } from "./estimate.js";
import { estimateOperation } from "./execute.js";
import { videoRequestFor } from "./video-generate.js";

let cwd: string;
let net: FakeProviderNetwork;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-estimate-"));
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  vi.mocked(catalogImageCostUsd).mockClear();
  rmSync(cwd, { recursive: true, force: true });
});

function descriptor(operation: string): CapabilityDescriptor {
  const found = getCapability(operation);
  if (!found) throw new Error(`no capability ${operation}`);
  return found;
}

describe("estimateFor", () => {
  it("is exactly zero for every local operation", async () => {
    for (const operation of ["media.resize", "media.thumbnail", "media.inspect"]) {
      const estimate = await estimateFor(descriptor(operation), null, null, { input: "in.png", width: 8, height: 8, output: "out.png" });
      expect(estimate).toEqual({ status: "estimated", usd: "0.00", basis: "none", source: `local:${operation}` });
    }
  });

  it("is exactly zero for the mock provider", async () => {
    const estimate = await estimateFor(descriptor("image.generate"), "mock", null, { provider: "mock", prompt: "x", output: "m.png", width: 8, height: 8 });
    expect(estimate).toEqual({ status: "estimated", usd: "0.00", basis: "none", source: "mock:mock" });
  });

  it("is the catalog price, as a decimal string, for a priced image request", async () => {
    const model = defaultModel("openai", "image").id;
    expect(findModel("openai", "image", model)?.price?.usd).toBeGreaterThan(0);
    const listed = catalogImageCostUsd("openai", model, 1);
    expect(listed).toBeGreaterThan(0);

    const estimate = await estimateFor(descriptor("image.generate"), "openai", model, { provider: "openai", prompt: "x", output: "o.png" });
    expect(estimate.status).toBe("estimated");
    expect(estimate.basis).toBe("catalog");
    expect(estimate.source).toBe(`catalog:openai/${model}`);
    expect(isUsdString(estimate.usd)).toBe(true);
    expect(estimate.usd).toBe(formatUsd(fromEstimatorUsd(listed as number)));
  });

  it("is the catalog-priced usage, as a decimal string, for a priced video request", async () => {
    const model = defaultModel("grok", "video").id;
    const params = { provider: "grok", prompt: "a paper boat", duration: 5 };
    const expected = await expectedVideoCostUsd("grok", videoRequestFor(model, params));
    expect(expected).toBeGreaterThan(0);

    const estimate = await estimateFor(descriptor("video.generate"), "grok", model, params);
    expect(estimate).toEqual({ status: "estimated", usd: formatUsd(fromEstimatorUsd(expected as number)), basis: "catalog", source: `catalog:grok/${model}` });
  });

  it("is unknown, with no amount, when the catalog has no price", async () => {
    vi.mocked(catalogImageCostUsd).mockReturnValueOnce(undefined);
    const model = defaultModel("openai", "image").id;
    const estimate = await estimateFor(descriptor("image.generate"), "openai", model, { provider: "openai", prompt: "x", output: "o.png" });
    expect(estimate.status).toBe("unknown");
    expect(estimate).not.toHaveProperty("usd");
    expect(estimate.basis).toBe("none");
  });
});

describe("estimateOperation", () => {
  it("prices a paid request with no key set, writes nothing and calls no provider", async () => {
    const before = readdirSync(cwd);
    const result = await estimateOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "o.png" } }, { cwd, via: "cli" });
    if (!result.ok) throw new Error(`expected an estimate, got ${result.failure.code}`);
    expect(result.estimate).toMatchObject({
      operation: "image.generate",
      provider: "openai",
      model: defaultModel("openai", "image").id,
      location: "remote",
      executionMode: "sync",
      decision: { outcome: "allowed", rules: [] },
      refusal: null,
    });
    expect(result.estimate.estimate.status).toBe("estimated");
    expect(readdirSync(cwd)).toEqual(before);
    expect(existsSync(join(cwd, "o.png"))).toBe(false);
    expect(net.requests).toHaveLength(0);
  });

  it("reports an unpriced request as unknown with no amount", async () => {
    vi.mocked(catalogImageCostUsd).mockReturnValueOnce(undefined);
    const result = await estimateOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "o.png" } }, { cwd, via: "cli" });
    if (!result.ok) throw new Error(`expected an estimate, got ${result.failure.code}`);
    expect(result.estimate.estimate.status).toBe("unknown");
    expect(result.estimate.estimate).not.toHaveProperty("usd");
    expect(net.requests).toHaveLength(0);
  });

  it("is exactly zero for a local operation whose input does not exist yet", async () => {
    const result = await estimateOperation({ operation: "media.resize", params: { input: "missing.png", width: 8, height: 8, output: "out.png" } }, { cwd, via: "cli" });
    if (!result.ok) throw new Error(`expected an estimate, got ${result.failure.code}`);
    expect(result.estimate).toMatchObject({ provider: null, model: null, location: "local", estimate: { status: "estimated", usd: "0.00" } });
  });

  it("refuses what the contract refuses: an unknown operation and a bad parameter", async () => {
    const unknown = await estimateOperation({ operation: "image.upscale", params: {} }, { cwd, via: "cli" });
    expect(unknown.ok).toBe(false);
    const bad = await estimateOperation({ operation: "media.resize", params: { input: "a.png", width: "wide", height: 8, output: "b.png" } }, { cwd, via: "cli" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.failure.code).toBe("USAGE_ERROR");
  });
});
