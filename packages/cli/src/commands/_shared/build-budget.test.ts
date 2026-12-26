import { describe, expect, it } from "vitest";
import { recordUsage } from "@vibeframe/ai-providers";

import { BuildBudget, OVER_BUDGET, describeRefusals, failedUnbilled } from "./build-budget.js";

/** A call the provider bills `usd` for, as xAI and Runway report it. */
const billed = (usd: number) => async () => {
  recordUsage({ provider: "grok", kind: "video", model: "grok-imagine-video-1.5", amount: { unit: "usd", amount: usd } });
  return { success: true };
};
const unbilled = (success: boolean) => async () => ({ success });

describe("BuildBudget", () => {
  it("refuses a call whose estimate would cross the cap, and names it", async () => {
    const budget = new BuildBudget(1);
    expect(await budget.spend({ beatId: "a", asset: "video", estimateUsd: 0.7 }, billed(0.7))).toEqual({ success: true });
    const ran: string[] = [];
    const refused = await budget.spend({ beatId: "b", asset: "video", estimateUsd: 0.7 }, async () => {
      ran.push("b");
      return { success: true };
    });
    expect(refused).toBe(OVER_BUDGET);
    expect(ran).toEqual([]);
    expect(budget.refusals).toEqual([{ beatId: "b", asset: "video", estimateUsd: 0.7, committedUsd: 0.7 }]);
    expect(describeRefusals(budget)).toMatch(/\$1\.00 cost cap: 1 paid call not made \(first: video for beat "b", \$0\.70 on top of \$0\.70/);
  });

  it("settles each call at what was billed, so an overrun stops the next call", async () => {
    const budget = new BuildBudget(1.5);
    await budget.spend({ asset: "keyframe", estimateUsd: 0.7 }, billed(0.9));
    expect(budget.committedUsd).toBeCloseTo(0.9, 9);
    expect(await budget.spend({ asset: "video", estimateUsd: 0.7 }, billed(0.7))).toBe(OVER_BUDGET);
  });

  it("charges nothing for a failed call with no billed usage, and keeps the estimate otherwise", async () => {
    const budget = new BuildBudget();
    const failed = (r: { success: boolean }) => !r.success;
    await budget.spend({ asset: "video", estimateUsd: 0.7 }, unbilled(false), failed);
    expect(budget.committedUsd).toBe(0);
    // Still running at the provider: nothing billed yet, the estimate stands.
    await budget.spend({ asset: "video", estimateUsd: 0.7 }, unbilled(true), failed);
    expect(budget.committedUsd).toBeCloseTo(0.7, 9);
  });

  it("keeps the reservation of a call that threw, since it may have been billed", async () => {
    const budget = new BuildBudget(10);
    await expect(
      budget.spend({ asset: "music", estimateUsd: 0.5 }, async () => {
        throw new Error("socket hang up");
      })
    ).rejects.toThrow("socket hang up");
    expect(budget.committedUsd).toBeCloseTo(0.5, 9);
  });

  it("reserves before awaiting, so concurrent calls cannot both pass the check", async () => {
    const budget = new BuildBudget(1);
    const results = await Promise.all([
      budget.spend({ asset: "video", estimateUsd: 0.7 }, billed(0.7)),
      budget.spend({ asset: "video", estimateUsd: 0.7 }, billed(0.7)),
    ]);
    expect(results.filter((r) => r === OVER_BUDGET)).toHaveLength(1);
  });

  it("without a cap, tracks spend and refuses nothing", async () => {
    const budget = new BuildBudget();
    await budget.spend({ asset: "video", estimateUsd: 100 }, billed(120));
    expect(budget.committedUsd).toBeCloseTo(120, 9);
    expect(describeRefusals(budget)).toBeUndefined();
  });
});

describe("failedUnbilled", () => {
  it("gives a refused call's estimate back, and keeps an unconfirmed one reserved", async () => {
    const budget = new BuildBudget(1);
    await budget.spend({ beatId: "a", asset: "video", estimateUsd: 0.6 }, async () => ({ success: false, errorKind: "moderation" }), failedUnbilled);
    expect(budget.committedUsd).toBe(0);

    await budget.spend({ beatId: "a", asset: "video", estimateUsd: 0.6 }, async () => ({ success: false, errorKind: "unconfirmed" }), failedUnbilled);
    expect(budget.committedUsd).toBeCloseTo(0.6);
  });
});
