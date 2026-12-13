import { describe, expect, it } from "vitest";

import { estimateImageCostUsd } from "./image-cost.js";

describe("estimateImageCostUsd", () => {
  it("prices each provider and model per image instead of reporting zero", () => {
    expect(estimateImageCostUsd("openai", undefined, 1).costUsd).toBe(0.211);
    expect(estimateImageCostUsd("openai", "flare", 2).costUsd).toBe(0.422);
    expect(estimateImageCostUsd("gemini", "lite", 1).costUsd).toBe(0.034);
    expect(estimateImageCostUsd("gemini", undefined, 3).costUsd).toBe(0.101);
    expect(estimateImageCostUsd("grok", "pro", 1).costUsd).toBe(0.08);
    expect(estimateImageCostUsd("grok", undefined, 1).costUsd).toBe(0.02);
  });

  it("scales OpenAI by the pixels of an explicit size, which drive its output tokens", () => {
    expect(estimateImageCostUsd("openai", undefined, 1, undefined, "1536x1024").costUsd).toBe(0.317);
    expect(estimateImageCostUsd("openai", undefined, 1, undefined, "1024x1024").costUsd).toBe(0.211);
    expect(estimateImageCostUsd("openai", undefined, 1, undefined, "auto").costUsd).toBe(0.211);
    expect(estimateImageCostUsd("gemini", undefined, 1, undefined, "1536x1024").costUsd).toBe(0.034);
  });

  it("prices Gemini at the requested size", () => {
    expect(estimateImageCostUsd("gemini", undefined, 1, "4K").costUsd).toBe(0.113);
    expect(estimateImageCostUsd("gemini", "3.1-flash", 2, "512px").costUsd).toBe(0.09);
    expect(estimateImageCostUsd("gemini", "pro", 1, "4K").costUsd).toBe(0.24);
    expect(estimateImageCostUsd("gemini", "lite", 1, "1K").costUsd).toBe(0.034);
  });

  it("labels the figure as an estimate", () => {
    expect(estimateImageCostUsd("grok", undefined, 1).warnings[0]).toMatch(/upper-bound estimate/);
  });

  it("falls back to the tier upper bound for providers without list prices", () => {
    const result = estimateImageCostUsd("runway", undefined, 1);
    expect(result.costUsd).toBeGreaterThan(0);
    expect(result.warnings[0]).toMatch(/tier upper bound/);
  });
});
