/**
 * Estimating a workflow on the fake provider network with no key set: a
 * paid video step is priced at exactly what the contract's
 * `estimateOperation` gives the same request, local and mock steps and
 * approval gates cost zero, an unpriced step is unknown (not zero) and makes
 * the total a lower bound, and the budget is compared in bigint money.
 * A step's outcome contract is priced with it: the step's `maxUsd` is every
 * attempt the contract allows, capped by its maxSpendUsd, `maxTotalUsd`
 * sums those, and a first attempt over maxSpendUsd is refused with the
 * step named. Nothing reaches the network, no job store is created and no
 * file is written.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../commands/_shared/image-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/_shared/image-cost.js")>();
  return { ...actual, catalogImageCostUsd: vi.fn(actual.catalogImageCostUsd) };
});

import { catalogImageCostUsd } from "../commands/_shared/image-cost.js";
import { estimateOperation } from "../execution/execute.js";
import { add, formatUsd, parseUsd } from "../policy/money.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { estimateWorkflow } from "./estimate.js";
import { validateWorkflow, type WorkflowContext } from "./validate.js";
import type { ValidatedWorkflow } from "./types.js";

let root: string;
let cwd: string;
let stateDir: string;
let ctx: WorkflowContext;
let net: FakeProviderNetwork;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-workflow-estimate-"));
  cwd = join(root, "project");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  ctx = { cwd, via: "cli", stateDir };
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  vi.mocked(catalogImageCostUsd).mockClear();
  rmSync(root, { recursive: true, force: true });
});

const VIDEO_PARAMS = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

/** A mock still, a paid image-to-video step on it, an approval gate and a local transcode. */
const PAID = {
  version: 1,
  name: "paid video",
  inputs: { prompt: { type: "string", default: "a paper boat drifts" } },
  budget: { usd: "100" },
  steps: [
    { id: "still", operation: "image.generate", params: { provider: "mock", prompt: "${{ inputs.prompt }}", output: "still.png", width: 64, height: 36 } },
    { id: "clip", operation: "video.generate", params: { provider: "grok", prompt: "${{ inputs.prompt }}", duration: 5, image: "${{ steps.still.output }}", output: "clip.mp4" } },
    { id: "review", operation: "approval", needs: ["clip"] },
    { id: "final", operation: "media.transcode", params: { input: "${{ steps.clip.output }}", output: "final.mp4" }, needs: ["review"] },
  ],
};

async function validated(definition: unknown): Promise<ValidatedWorkflow> {
  const result = await validateWorkflow(definition, {}, ctx);
  if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  return result.validated;
}

function expectNothingHappened(): void {
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd)).toEqual([]);
  expect(existsSync(stateDir)).toBe(false);
}

describe("estimateWorkflow", () => {
  it("prices a paid video step at what estimateOperation gives the same request, with no key and no request", async () => {
    const contract = await estimateOperation({ operation: "video.generate", params: { ...VIDEO_PARAMS, image: "still.png", output: "clip.mp4" } }, ctx);
    if (!contract.ok) throw new Error(contract.failure.error);
    expect(contract.estimate.estimate.status).toBe("estimated");

    const result = await estimateWorkflow(await validated(PAID), ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const { estimate } = result;
    const byId = Object.fromEntries(estimate.steps.map((step) => [step.id, step]));

    expect(byId.clip).toMatchObject({ operation: "video.generate", provider: "grok", model: contract.estimate.model, refusal: null });
    expect(byId.clip.estimate).toEqual(contract.estimate.estimate);
    expect(byId.still).toMatchObject({ provider: "mock", model: null, estimate: { status: "estimated", usd: "0.00" } });
    expect(byId.review).toMatchObject({ operation: "approval", provider: null, model: null, estimate: { status: "estimated", usd: "0.00" } });
    expect(byId.final).toMatchObject({ provider: null, model: null, estimate: { status: "estimated", usd: "0.00" } });

    expect(estimate.totalUsd).toBe(contract.estimate.estimate.usd);
    expect(estimate.unknownSteps).toEqual([]);
    expect(estimate.lowerBound).toBe(false);
    expect(estimate.budget).toEqual({ usd: "100.00", exceeded: false });
    expectNothingHappened();
  });

  it("reports an unpriced step as unknown, not zero, and the total as a lower bound", async () => {
    vi.mocked(catalogImageCostUsd).mockReturnValue(undefined);
    try {
      const definition = {
        ...PAID,
        steps: [{ ...PAID.steps[0], params: { provider: "openai", prompt: "${{ inputs.prompt }}", output: "still.png" } }, ...PAID.steps.slice(1)],
      };
      const result = await estimateWorkflow(await validated(definition), ctx);
      if (!result.ok) throw new Error(result.failure.error);
      const still = result.estimate.steps.find((step) => step.id === "still");
      expect(still?.estimate.status).toBe("unknown");
      expect(still?.estimate).not.toHaveProperty("usd");
      expect(result.estimate.unknownSteps).toEqual(["still"]);
      expect(result.estimate.lowerBound).toBe(true);
      const clip = result.estimate.steps.find((step) => step.id === "clip");
      expect(result.estimate.totalUsd).toBe(clip?.estimate.usd);
      expectNothingHappened();
    } finally {
      const actual = await vi.importActual<typeof import("../commands/_shared/image-cost.js")>("../commands/_shared/image-cost.js");
      vi.mocked(catalogImageCostUsd).mockImplementation(actual.catalogImageCostUsd);
    }
  });

  it("sums several paid steps exactly and flags a total over the budget", async () => {
    const definition = {
      version: 1,
      name: "two clips",
      budget: { usd: "0.000001" },
      steps: [
        { id: "a", operation: "video.generate", params: VIDEO_PARAMS },
        { id: "b", operation: "video.generate", params: { ...VIDEO_PARAMS, prompt: "a second boat" } },
      ],
    };
    const contract = await estimateOperation({ operation: "video.generate", params: VIDEO_PARAMS }, ctx);
    if (!contract.ok || contract.estimate.estimate.usd === undefined) throw new Error("expected a priced video request");
    const one = parseUsd(contract.estimate.estimate.usd);

    const result = await estimateWorkflow(await validated(definition), ctx);
    if (!result.ok) throw new Error(result.failure.error);
    expect(result.estimate.totalUsd).toBe(formatUsd(add(one, one)));
    expect(result.estimate.budget).toEqual({ usd: "0.000001", exceeded: true });
    expectNothingHappened();
  });

  it("cannot price a step whose priced parameter comes from another step's result", async () => {
    const definition = {
      version: 1,
      name: "derived length",
      steps: [
        { id: "probe", operation: "media.inspect", params: { input: "reference.mp4" } },
        { id: "clip", operation: "video.generate", params: { ...VIDEO_PARAMS, duration: "${{ steps.probe.result.seconds }}" } },
      ],
    };
    const result = await estimateWorkflow(await validated(definition), ctx);
    if (!result.ok) throw new Error(result.failure.error);
    const clip = result.estimate.steps.find((step) => step.id === "clip");
    expect(clip).toMatchObject({ provider: "grok", estimate: { status: "unknown" } });
    expect(result.estimate).toMatchObject({ totalUsd: "0.00", unknownSteps: ["clip"], lowerBound: true, budget: null });
    expectNothingHappened();
  });

  it("accounts for a step's outcome contract: every allowed attempt, capped by its maxSpendUsd", async () => {
    const contract = await estimateOperation({ operation: "video.generate", params: VIDEO_PARAMS }, ctx);
    if (!contract.ok || contract.estimate.estimate.usd === undefined) throw new Error("expected a priced video request");
    const one = parseUsd(contract.estimate.estimate.usd);
    const three = one * 3n;
    const cap = formatUsd(one * 2n);
    const definition = {
      version: 1,
      name: "contracted clips",
      steps: [
        { id: "a", operation: "video.generate", params: VIDEO_PARAMS, outcome: { attempts: { max: 3 } } },
        { id: "b", operation: "video.generate", params: { ...VIDEO_PARAMS, prompt: "a second boat" }, outcome: { attempts: { max: 3 }, maxSpendUsd: cap } },
        { id: "c", operation: "video.generate", params: { ...VIDEO_PARAMS, prompt: "a third boat" } },
      ],
    };
    const result = await estimateWorkflow(await validated(definition), ctx);
    if (!result.ok) throw new Error(result.failure.error);
    const byId = Object.fromEntries(result.estimate.steps.map((step) => [step.id, step]));
    expect(byId.a.estimate).toEqual(contract.estimate.estimate);
    expect(byId.a.maxUsd).toBe(formatUsd(three));
    expect(byId.b.maxUsd).toBe(cap);
    expect(byId.c).not.toHaveProperty("maxUsd");
    // The total stays on the first attempts; the worst case is beside it.
    expect(result.estimate.totalUsd).toBe(formatUsd(one * 3n));
    expect(result.estimate.maxTotalUsd).toBe(formatUsd(add(add(three, parseUsd(cap)), one)));
    expectNothingHappened();

    // A workflow without a contract has no worst case to report.
    const plain = await estimateWorkflow(await validated({ ...definition, steps: [definition.steps[2]] }), ctx);
    if (!plain.ok) throw new Error(plain.failure.error);
    expect(plain.estimate).not.toHaveProperty("maxTotalUsd");
  });

  it("refuses a step whose first attempt is over its outcome contract's maxSpendUsd, naming it", async () => {
    const definition = { version: 1, name: "over the contract", steps: [{ id: "clip", operation: "video.generate", params: VIDEO_PARAMS, outcome: { maxSpendUsd: "0.000001" } }] };
    const result = await estimateWorkflow(await validated(definition), ctx);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.failure.code).toBe("POLICY_DENIED");
    expect(result.failure.data).toMatchObject({ step: "clip", rule: "outcome_max_spend", maxSpendUsd: "0.000001" });
    expectNothingHappened();
  });

  it("returns the contract's refusal of a step, naming it", async () => {
    const definition = { version: 1, name: "bad model", steps: [{ id: "clip", operation: "video.generate", params: { ...VIDEO_PARAMS, model: "no-such-model" } }] };
    const result = await estimateWorkflow(await validated(definition), ctx);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.failure.code).toBe("USAGE_ERROR");
    expect(result.failure.data).toMatchObject({ step: "clip" });
    expectNothingHappened();
  });
});
