/**
 * Routing through the contract's one assess step, with the real image
 * adapters on the fake provider network (placeholder keys, no paid call).
 * Prices come from the catalog through estimateFor, never from this file.
 *
 * - A constraint-only request under `cheapest` runs on the cheapest
 *   eligible provider; the receipt lists every candidate with its reason
 *   and estimate, and only the winner's host saw a request.
 * - A named provider is honoured under `cheapest` even when a cheaper one
 *   is eligible, and each way it cannot serve the request is refused with
 *   a reason and no provider request.
 * - A request no candidate accepts is refused with NO_ELIGIBLE_PROVIDER and
 *   one reason per candidate.
 * - local_only (request or policy) never reaches a cloud provider, and a
 *   request cannot loosen a local-only policy.
 * - A request with no routing member runs where it always did, with the
 *   decision only added.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IMAGE_GENERATOR_PROVIDERS, defaultModel, listModels, modelLifecycle } from "@vibeframe/ai-providers";

import { catalogImageCostUsd } from "../commands/_shared/image-cost.js";
import type { StructuredError } from "../commands/output.js";
import { formatUsd, fromEstimatorUsd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import type { ExecutionContext, ExecutionRequest, Receipt } from "./contract.js";
import { estimateOperation, executeOperation, prepareOperation, validateOperation } from "./execute.js";
import type { RoutingDecision, RoutingRequest } from "./routing.js";

const KEYS: Record<string, string> = { openai: "OPENAI_API_KEY", gemini: "GOOGLE_API_KEY", grok: "XAI_API_KEY" };
const HOSTS: Record<string, string> = { openai: "api.openai.com", gemini: "generativelanguage.googleapis.com", grok: "api.x.ai" };

let cwd: string;
let stateDir: string;
let ctx: ExecutionContext;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "vibe-routing-"));
  stateDir = join(mkdtempSync(join(tmpdir(), "vibe-routing-state-")), "runtime");
  ctx = { cwd, via: "cli", stateDir };
  for (const name of Object.values(KEYS)) process.env[name] = `test-${name.toLowerCase()}`;
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(cwd, { recursive: true, force: true });
  rmSync(join(stateDir, ".."), { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

const image = (params: Record<string, unknown>, routing?: RoutingRequest): ExecutionRequest => ({
  operation: "image.generate",
  params: { prompt: "a title card", output: "card.png", ...params },
  ...(routing ? { routing } : {}),
});

/** Each image provider's catalog price for the request, as the estimate states it. */
const catalogPrice = (provider: string) => formatUsd(fromEstimatorUsd(catalogImageCostUsd(provider, defaultModel(provider, "image").id, 1) as number));

function receiptOf(result: Awaited<ReturnType<typeof executeOperation>>): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

/** The refusal of execute, validate and prepare (the job submit path), asserting they agree and nothing reached the network or the disk. */
async function refused(request: ExecutionRequest): Promise<StructuredError> {
  const executed = await executeOperation(request, ctx);
  const validated = await validateOperation(request, ctx);
  const prepared = await prepareOperation(request, ctx);
  if (executed.ok || validated.ok || prepared.ok) throw new Error("expected every entry point to refuse");
  expect(validated.failure.code).toBe(executed.failure.code);
  expect(prepared.failure.code).toBe(executed.failure.code);
  expect(validated.failure.data?.routing).toEqual(executed.failure.data?.routing);
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd)).toEqual([]);
  return executed.failure;
}

const routingOf = (failure: StructuredError) => failure.data?.routing as RoutingDecision;
const reasonOf = (decision: RoutingDecision, provider: string | null) => decision.candidates.find((c) => c.provider === provider)?.reason;

describe("cheapest selection", () => {
  it("runs a constraint-only request on the cheapest eligible provider and records every candidate on the receipt", async () => {
    const prices = Object.fromEntries(IMAGE_GENERATOR_PROVIDERS.map((p) => [p, catalogPrice(p)]));
    // The test needs three different prices, or it proves nothing.
    expect(new Set(Object.values(prices)).size).toBe(IMAGE_GENERATOR_PROVIDERS.length);
    const cheapest = [...IMAGE_GENERATOR_PROVIDERS].sort((a, b) => Number(prices[a]) - Number(prices[b]))[0];

    const receipt = receiptOf(await executeOperation(image({}, { policy: "cheapest" }), ctx));
    expect(receipt.status).toBe("completed");
    expect(receipt.provider).toBe(cheapest);
    expect(receipt.model).toBe(defaultModel(cheapest, "image").id);

    const routing = receipt.routing!;
    expect(routing).toMatchObject({ version: "1", operation: "image.generate", policy: "cheapest", requested: { provider: null, model: null } });
    expect(routing.winner).toEqual({ provider: cheapest, model: defaultModel(cheapest, "image").id, location: "remote" });
    expect(routing.rule).toMatch(/^cheapest/);
    expect(routing.candidates.map((c) => c.provider)).toEqual([...IMAGE_GENERATOR_PROVIDERS, "mock"]);
    for (const provider of IMAGE_GENERATOR_PROVIDERS) {
      const entry = routing.candidates.find((c) => c.provider === provider)!;
      expect(entry).toMatchObject({ eligible: true, reason: { code: "eligible" }, location: "remote", estimate: { status: "estimated", usd: prices[provider], basis: "catalog" } });
    }
    expect(reasonOf(routing, "mock")?.code).toBe("named_only");

    // The only provider request went to the winner.
    expect(net.requests.length).toBeGreaterThan(0);
    expect(new Set(net.requests.map((req) => req.host))).toEqual(new Set([HOSTS[cheapest]]));
  });

  it("returns the same decision from validate, estimate and the receipt, on repeated runs", async () => {
    const request = image({}, { policy: "cheapest" });
    const first = await validateOperation(request, ctx);
    const second = await validateOperation(request, ctx);
    const estimated = await estimateOperation(request, ctx);
    if (!first.ok || !second.ok || !estimated.ok) throw new Error("expected validate and estimate to pass");
    expect(second.validated.routing).toEqual(first.validated.routing);
    expect(JSON.stringify(second.validated.routing)).toBe(JSON.stringify(first.validated.routing));
    expect(estimated.estimate.routing).toEqual(first.validated.routing);
    expect(net.requests).toHaveLength(0);

    const receipt = receiptOf(await executeOperation(request, ctx));
    expect(receipt.routing).toEqual(first.validated.routing);
  });

  it("skips a provider with no key and runs the next cheapest", async () => {
    const prices = Object.fromEntries(IMAGE_GENERATOR_PROVIDERS.map((p) => [p, catalogPrice(p)]));
    const [cheapest, next] = [...IMAGE_GENERATOR_PROVIDERS].sort((a, b) => Number(prices[a]) - Number(prices[b]));
    delete process.env[KEYS[cheapest]];
    const receipt = receiptOf(await executeOperation(image({}, { policy: "cheapest" }), ctx));
    expect(receipt.provider).toBe(next);
    expect(reasonOf(receipt.routing!, cheapest)?.code).toBe("missing_key");
    expect(new Set(net.requests.map((req) => req.host))).toEqual(new Set([HOSTS[next]]));
  });
});

describe("an explicit provider is honoured or refused, never replaced", () => {
  it("runs the named provider under cheapest even when a cheaper one is eligible", async () => {
    const prices = Object.fromEntries(IMAGE_GENERATOR_PROVIDERS.map((p) => [p, catalogPrice(p)]));
    const dearest = [...IMAGE_GENERATOR_PROVIDERS].sort((a, b) => Number(prices[b]) - Number(prices[a]))[0];
    const receipt = receiptOf(await executeOperation(image({ provider: dearest }, { policy: "cheapest" }), ctx));
    expect(receipt.provider).toBe(dearest);
    expect(receipt.routing).toMatchObject({ policy: "explicit", requested: { provider: dearest }, winner: { provider: dearest } });
    for (const other of IMAGE_GENERATOR_PROVIDERS.filter((p) => p !== dearest)) expect(reasonOf(receipt.routing!, other)?.code).toBe("not_requested");
    expect(new Set(net.requests.map((req) => req.host))).toEqual(new Set([HOSTS[dearest]]));
  });

  it("refuses a named provider with no key (missing_key)", async () => {
    delete process.env.GOOGLE_API_KEY;
    const failure = await refused(image({ provider: "gemini" }, { policy: "cheapest" }));
    expect(failure.code).toBe("API_KEY_MISSING");
    expect(reasonOf(routingOf(failure), "gemini")?.code).toBe("missing_key");
    expect(routingOf(failure).winner).toBeNull();
  });

  it("refuses a parameter the named provider does not take (unsupported_parameter)", async () => {
    const failure = await refused(image({ provider: "gemini", size: "1024x1024" }, { policy: "cheapest" }));
    expect(failure.code).toBe("USAGE_ERROR");
    expect(reasonOf(routingOf(failure), "gemini")?.code).toBe("unsupported_parameter");
  });

  it("refuses an unknown model (unknown_model)", async () => {
    const failure = await refused(image({ provider: "openai", model: "no-such-image-model" }, {}));
    expect(failure.code).toBe("USAGE_ERROR");
    expect(reasonOf(routingOf(failure), "openai")?.code).toBe("unknown_model");
  });

  const retired = IMAGE_GENERATOR_PROVIDERS.flatMap((provider) =>
    listModels({ provider, kind: "image" })
      .filter((m) => modelLifecycle(m).state === "retired")
      .map((m) => ({ provider, model: m.id })),
  )[0];
  it.skipIf(!retired)("refuses a retired model (retired_model)", async () => {
    const failure = await refused(image({ provider: retired!.provider, model: retired!.model }, { policy: "cheapest" }));
    expect(failure.code).toBe("USAGE_ERROR");
    expect(reasonOf(routingOf(failure), retired!.provider)?.code).toBe("retired_model");
  });

  it("refuses a named cloud provider under local_only placement (PROVIDER_NOT_ELIGIBLE, placement)", async () => {
    const failure = await refused(image({ provider: "openai" }, { execution: "local_only" }));
    expect(failure.code).toBe("PROVIDER_NOT_ELIGIBLE");
    expect(failure.data?.reason).toMatchObject({ code: "placement" });
    expect(routingOf(failure).winner).toBeNull();
  });

  it("refuses a named provider priced above maxCostUsd (PROVIDER_NOT_ELIGIBLE, over_max_cost)", async () => {
    const failure = await refused(image({ provider: "openai" }, { maxCostUsd: "0.000001" }));
    expect(failure.code).toBe("PROVIDER_NOT_ELIGIBLE");
    expect(failure.data?.reason).toMatchObject({ code: "over_max_cost" });
  });

  it("refuses a named provider the policy does not allow (POLICY_DENIED, policy)", async () => {
    setPolicy({ allowedProviders: ["gemini"] });
    const failure = await refused(image({ provider: "openai" }, { policy: "cheapest" }));
    expect(failure.code).toBe("POLICY_DENIED");
    expect(failure.data?.rule).toBe("allowed_providers");
    expect(reasonOf(routingOf(failure), "openai")).toMatchObject({ code: "policy", rule: "allowed_providers" });
  });
});

describe("a request no provider can satisfy", () => {
  it("is refused with NO_ELIGIBLE_PROVIDER and one reason per candidate, before any provider request", async () => {
    // No image provider takes both an exact size and a size class.
    const request = image({ size: "1024x1024", resolution: "1K" }, { policy: "cheapest" });
    const failure = await refused(request);
    expect(failure.code).toBe("NO_ELIGIBLE_PROVIDER");
    const routing = routingOf(failure);
    expect(routing.winner).toBeNull();
    expect(routing.candidates.map((c) => [c.provider, c.eligible, c.reason.code])).toEqual([
      ...IMAGE_GENERATOR_PROVIDERS.map((p) => [p, false, "unsupported_parameter"]),
      ["mock", false, "named_only"],
    ]);
    // Estimate refuses it the way validate does.
    const estimated = await estimateOperation(request, ctx);
    expect(estimated.ok ? "estimated" : estimated.failure.code).toBe("NO_ELIGIBLE_PROVIDER");
    expect(net.requests).toHaveLength(0);
  });
});

describe("local-only is never bypassed", () => {
  it("refuses a cloud-only operation under request placement local_only with every cloud key set", async () => {
    const failure = await refused(image({}, { policy: "cheapest", execution: "local_only" }));
    expect(failure.code).toBe("NO_ELIGIBLE_PROVIDER");
    const routing = routingOf(failure);
    for (const provider of IMAGE_GENERATOR_PROVIDERS) expect(reasonOf(routing, provider)?.code).toBe("placement");
    expect(reasonOf(routing, "mock")?.code).toBe("named_only");
  });

  it("refuses it under a localOnly policy, and no request placement loosens that", async () => {
    setPolicy({ localOnly: true });
    for (const execution of [undefined, "any", "cloud_only", "prefer_cloud", "prefer_local"] as const) {
      const failure = await refused(image({}, { policy: "cheapest", ...(execution ? { execution } : {}) }));
      expect(failure.code).toBe("NO_ELIGIBLE_PROVIDER");
      const routing = routingOf(failure);
      expect(routing.placement.policyLocalOnly).toBe(true);
      expect(routing.placement.effective).toBe(execution === "cloud_only" ? "none" : "local_only");
      for (const provider of IMAGE_GENERATOR_PROVIDERS) expect(reasonOf(routing, provider)?.code).toBe("placement");
    }
    const named = await refused(image({ provider: "grok" }, { execution: "cloud_only" }));
    expect(named.code).toBe("PROVIDER_NOT_ELIGIBLE");
  });
});

describe("a request with no routing member", () => {
  it("runs on the resolver's provider as before, with the decision added", async () => {
    // Only the Gemini key is set, so the resolver picks Gemini, as it always has.
    delete process.env.OPENAI_API_KEY;
    delete process.env.XAI_API_KEY;
    const receipt = receiptOf(await executeOperation(image({}), ctx));
    expect(receipt.status).toBe("completed");
    expect(receipt.provider).toBe("gemini");
    expect(receipt.routing).toMatchObject({ policy: "default", winner: { provider: "gemini" }, placement: { requested: null, effective: "any" } });
    expect(reasonOf(receipt.routing!, "openai")?.code).toBe("missing_key");
    expect(reasonOf(receipt.routing!, "gemini")?.code).toBe("eligible");
    expect(new Set(net.requests.map((req) => req.host))).toEqual(new Set([HOSTS.gemini]));
  });

  it("runs a named provider as before, and keeps the missing-key refusal it always had", async () => {
    const receipt = receiptOf(await executeOperation(image({ provider: "openai" }), ctx));
    expect(receipt.provider).toBe("openai");
    expect(receipt.routing).toMatchObject({ policy: "explicit", winner: { provider: "openai" } });

    delete process.env.XAI_API_KEY;
    const before = net.requests.length;
    // Validate passes as it did before routing (the key is read when the run starts); the run refuses with no request.
    const validated = await validateOperation(image({ provider: "grok", output: "g.png" }), ctx);
    expect(validated.ok).toBe(true);
    const executed = await executeOperation(image({ provider: "grok", output: "g.png" }), ctx);
    expect(executed.ok ? "ran" : executed.failure.code).toBe("API_KEY_MISSING");
    expect(net.requests.length).toBe(before);
  });
});
