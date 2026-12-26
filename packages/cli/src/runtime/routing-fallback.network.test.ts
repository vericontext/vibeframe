/**
 * Routing inside durable jobs, on the fake provider network through the
 * real image and video adapters (placeholder keys, no paid call). Prices
 * come from the catalog through the contract's estimate, never from this
 * file.
 *
 * - A routed job (a routing member, no provider named) whose attempt is
 *   rate-limited moves to the next eligible candidate when the remaining
 *   budget covers its estimate, records both steps on the job and its
 *   receipt, and settles the ledger once.
 * - Too little budget for the candidate fails the job with BUDGET_EXCEEDED
 *   naming the candidate and the amounts; the candidate gets no request.
 * - A non-retryable kind never falls back; an ambiguous kind (the provider
 *   may have billed it) does not either, and keeps its hold committed.
 * - A candidate the policy holds for approval waits, and runs only once
 *   approved.
 * - A provider the request named is never replaced.
 * - A routed job stores the decision validate returns for the same request.
 *
 * The adapters retry a 429 on their own; every refusal here says
 * `retry-after: 0`, so those retries do not wait.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IMAGE_GENERATOR_PROVIDERS } from "@vibeframe/ai-providers";

import type { ExecutionRequest } from "../execution/contract.js";
import { estimateOperation, validateOperation } from "../execution/execute.js";
import type { RoutingRequest } from "../execution/routing.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { compare, parseUsd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, jsonResponse, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";
import { executeJobSubmit } from "./executors.js";
import { startRuntime } from "./runtime.js";

const KEYS: Record<string, string> = { openai: "OPENAI_API_KEY", gemini: "GOOGLE_API_KEY", grok: "XAI_API_KEY" };
const HOSTS: Record<string, string> = { openai: "api.openai.com", gemini: "generativelanguage.googleapis.com", grok: "api.x.ai" };
const IMAGE_PATHS: Record<string, RegExp> = {
  openai: /^\/v1\/images\/(generations|edits)$/,
  gemini: /^\/v1beta\/models\/[^/]+:generateContent$/,
  grok: /^\/v1\/images\/(generations|edits)$/,
};

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution");
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(
  JSON.parse(readFileSync(join(SCHEMA_DIR, "receipt.schema.json"), "utf-8")) as Record<string, unknown>,
);

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-routing-fallback-"));
  stateDir = join(root, "state");
  project = join(root, "film");
  mkdirSync(project);
  for (const name of Object.values(KEYS)) process.env[name] = `test-${name.toLowerCase()}`;
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
});

afterEach(() => {
  engine.halt();
  store.close();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

const image = (routing?: RoutingRequest, params: Record<string, unknown> = {}): ExecutionRequest => ({
  operation: "image.generate",
  params: { prompt: "a title card", output: "card.png", ...params },
  ...(routing ? { routing } : {}),
});

/** Each image provider's estimate for the request, as the contract prices it (decimal-string USD). */
async function priceOf(provider: string): Promise<string> {
  const estimated = await estimateOperation(image(undefined, { provider }), { cwd: project, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error(`${provider} has no catalog price`);
  return estimated.estimate.estimate.usd;
}

/** The image providers from the cheapest up, with their prices; the test needs them all different. */
async function byPrice(): Promise<Array<{ provider: string; usd: string }>> {
  const priced = await Promise.all(IMAGE_GENERATOR_PROVIDERS.map(async (provider) => ({ provider, usd: await priceOf(provider) })));
  expect(new Set(priced.map((p) => p.usd)).size).toBe(priced.length);
  return priced.sort((a, b) => compare(parseUsd(a.usd), parseUsd(b.usd)));
}

/** Make `provider`'s image route answer with `status` (and `message`), counting nothing else. */
function refuse(provider: string, status: number, message: string): void {
  net.on("POST", HOSTS[provider], IMAGE_PATHS[provider], () => jsonResponse({ error: message }, status, { "retry-after": "0" }));
}

const requestsTo = (provider: string) => net.to(HOSTS[provider]).length;

async function submit(request: ExecutionRequest): Promise<string> {
  const submitted = await engine.submit({
    operation: request.operation,
    params: request.params,
    cwd: project,
    via: "cli",
    ...(request.routing ? { routing: request.routing } : {}),
  });
  if (!submitted.ok) throw new Error(`submit refused: ${submitted.failure.code}: ${submitted.failure.error}`);
  return submitted.job.id;
}

async function run(): Promise<void> {
  await engine.tick();
  await engine.idle();
}

const job = (id: string): Job => store.getJob(id)!;

function expectValidReceipt(receipt: unknown): void {
  const ok = validateReceipt(receipt);
  expect(validateReceipt.errors ?? []).toEqual([]);
  expect(ok).toBe(true);
}

describe("budget-gated fallback", () => {
  it("moves a rate-limited routed job to the next eligible candidate and completes, with both steps on the job and its receipt and the ledger settled once", async () => {
    const [first, second, third] = await byPrice();
    // Room for the second candidate's estimate once the first attempt's hold is released, and not for both at once.
    setPolicy({ maxSpendUsd: second.usd });
    refuse(first.provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image({ policy: "cheapest" }));
    expect(job(id)).toMatchObject({ provider: first.provider, reservation: { usd: first.usd, state: "reserved" } });
    await run();

    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.provider).toBe(second.provider);
    expect(done.attempts).toBe(2);
    expect(requestsTo(first.provider)).toBeGreaterThan(0);
    expect(requestsTo(second.provider)).toBe(1);
    expect(requestsTo(third.provider)).toBe(0);

    const step = { attempt: 1, from: first.provider, to: second.provider, kind: "rate-limit", outcome: "taken", estimateUsd: second.usd };
    expect(done.routing?.fallback).toEqual([step]);
    expect(done.routing?.winner?.provider).toBe(second.provider);
    expect(done.routing?.candidates.find((c) => c.provider === first.provider)?.reason.code).toBe("failed_attempt");
    expect(done.receipt?.routing).toEqual(done.routing);
    expect(done.receipt?.provider).toBe(second.provider);
    expectValidReceipt(done.receipt);
    expect(done.history.filter((h) => h.reason === "fallback")).toEqual([expect.objectContaining({ from: "running", to: "queued", attempt: 2 })]);

    const types = store.events(id).map((e) => e.type);
    expect(types.filter((t) => t === "routing_fallback")).toHaveLength(1);
    expect(types.filter((t) => t === "released")).toHaveLength(1);
    expect(types.filter((t) => t === "reserved")).toHaveLength(2);
    expect(types.filter((t) => t === "settled")).toHaveLength(1);
    expect(store.budget(second.usd)).toEqual({ limit: second.usd, reserved: "0.00", settled: second.usd, remaining: "0.00" });
  });

  it("fails with BUDGET_EXCEEDED naming the candidate, its estimate and the remaining amount when the budget does not cover the next candidate, and sends it nothing", async () => {
    const [first, second, third] = await byPrice();
    setPolicy({ maxSpendUsd: first.usd });
    refuse(first.provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image({ policy: "cheapest" }));
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.provider).toBe(first.provider);
    expect(failed.attempts).toBe(1);
    expect(failed.error?.code).toBe("BUDGET_EXCEEDED");
    expect(failed.error?.message).toContain(second.provider);
    expect(failed.error?.message).toContain(`$${second.usd}`);
    expect(failed.error?.message).toContain(`$${first.usd}`);
    expect(failed.error?.data).toMatchObject({
      candidate: { provider: second.provider },
      estimateUsd: second.usd,
      remainingUsd: first.usd,
      limitUsd: first.usd,
      failed: { provider: first.provider, kind: "rate-limit" },
    });
    expect(failed.routing?.fallback).toEqual([
      { attempt: 1, from: first.provider, to: second.provider, kind: "rate-limit", outcome: "refused", reason: "budget", estimateUsd: second.usd, remainingUsd: first.usd },
    ]);
    expect(failed.receipt?.routing).toEqual(failed.routing);
    expectValidReceipt(failed.receipt);
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);
    // The rate-limited attempt was not billed: its hold is released, nothing settled.
    expect(failed.reservation?.state).toBe("released");
    expect(store.budget(first.usd)).toEqual({ limit: first.usd, reserved: "0.00", settled: "0.00", remaining: first.usd });
  });

  it("fails with the provider's error and a no_candidate step when the request's maximum cost leaves no other candidate", async () => {
    const [first, second, third] = await byPrice();
    setPolicy({ maxSpendUsd: "10.00" });
    refuse(first.provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image({ policy: "cheapest", maxCostUsd: first.usd }));
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.kind).toBe("rate-limit");
    expect(failed.attempts).toBe(1);
    expect(failed.routing?.fallback).toEqual([{ attempt: 1, from: first.provider, to: null, kind: "rate-limit", outcome: "refused", reason: "no_candidate" }]);
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);
    expect(store.budget("10.00")).toMatchObject({ reserved: "0.00", settled: "0.00" });
  });

  it("does not fall back on a non-retryable kind", async () => {
    const [first, second, third] = await byPrice();
    setPolicy({ maxSpendUsd: "10.00" });
    refuse(first.provider, 400, "The size is not supported by this model.");

    const id = await submit(image({ policy: "cheapest" }));
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.kind).toBe("invalid-request");
    expect(failed.attempts).toBe(1);
    expect(failed.routing?.fallback).toBeUndefined();
    expect(store.events(id).some((e) => e.type === "routing_fallback")).toBe(false);
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);
  });

  it("does not fall back on an ambiguous kind, keeps its hold committed and records why", async () => {
    const [first, second, third] = await byPrice();
    setPolicy({ maxSpendUsd: "10.00" });
    refuse(first.provider, 500, "Internal error.");

    const id = await submit(image({ policy: "cheapest" }));
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.kind).toBe("unconfirmed");
    expect(failed.attempts).toBe(1);
    expect(failed.routing?.fallback).toEqual([{ attempt: 1, from: first.provider, to: null, kind: "unconfirmed", outcome: "refused", reason: "outcome_unknown" }]);
    expect(failed.receipt?.routing).toEqual(failed.routing);
    expectValidReceipt(failed.receipt);
    expect(failed.reservation).toEqual({ usd: first.usd, state: "committed" });
    expect(store.budget("10.00")).toMatchObject({ reserved: "0.00", settled: first.usd });
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);
  });

  it("holds a fallback candidate over the approval threshold in waiting_approval and sends it nothing until approved", async () => {
    const [first, second, third] = await byPrice();
    // The first candidate is at the threshold (no approval); the second is above it.
    setPolicy({ maxSpendUsd: "10.00", approvalThresholdUsd: first.usd });
    refuse(first.provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image({ policy: "cheapest" }));
    expect(job(id).policy?.outcome).toBe("allowed");
    await run();

    const waiting = job(id);
    expect(waiting.state).toBe("waiting_approval");
    expect(waiting.provider).toBe(second.provider);
    expect(waiting.policy?.outcome).toBe("approval_required");
    expect(waiting.reservation).toEqual({ usd: second.usd, state: "reserved" });
    expect(waiting.routing?.fallback).toEqual([{ attempt: 1, from: first.provider, to: second.provider, kind: "rate-limit", outcome: "taken", estimateUsd: second.usd }]);
    await run();
    expect(job(id).state).toBe("waiting_approval");
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);

    const approved = await engine.approve(id, "cli");
    if (!approved.ok) throw new Error(approved.failure.error);
    await run();
    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.provider).toBe(second.provider);
    expect(requestsTo(second.provider)).toBe(1);
    expect(requestsTo(third.provider)).toBe(0);
    expect(store.budget("10.00")).toMatchObject({ reserved: "0.00", settled: second.usd });
  });

  it("never moves a job whose request named its provider to another provider after a retryable failure", async () => {
    const [first, second, third] = await byPrice();
    setPolicy({ maxSpendUsd: "10.00" });
    refuse(first.provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image({ policy: "cheapest" }, { provider: first.provider }));
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.provider).toBe(first.provider);
    expect(failed.error?.kind).toBe("rate-limit");
    expect(failed.attempts).toBe(1);
    expect(failed.routing?.policy).toBe("explicit");
    expect(failed.routing?.fallback).toBeUndefined();
    expect(requestsTo(first.provider)).toBeGreaterThan(0);
    expect(requestsTo(second.provider)).toBe(0);
    expect(requestsTo(third.provider)).toBe(0);
    expect(store.budget("10.00")).toMatchObject({ reserved: "0.00", settled: "0.00" });
  });

  it("does not fall back for a job without a routing member: it fails on its provider as before", async () => {
    setPolicy({ maxSpendUsd: "10.00" });
    // The provider the resolver picks for a request that names none.
    const plain = await estimateOperation(image(), { cwd: project, via: "cli", stateDir });
    if (!plain.ok) throw new Error(plain.failure.error);
    const provider = plain.estimate.provider!;
    refuse(provider, 429, "Rate limit exceeded: too many requests.");

    const id = await submit(image());
    expect(job(id).routing?.policy).toBe("default");
    await run();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.kind).toBe("rate-limit");
    expect(failed.routing?.fallback).toBeUndefined();
    const others = IMAGE_GENERATOR_PROVIDERS.filter((p) => p !== provider);
    for (const other of others) expect(requestsTo(other)).toBe(0);
  });

  it("falls back from a rate-limited video submit to the next preferred provider and collects its result", async () => {
    process.env.RUNWAY_API_SECRET = "test-runway";
    // No spend limit: the catalog has no price for Runway's request, which a spend limit would refuse.
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    net.on("POST", "api.x.ai", /^\/v1\/videos\/generations$/, () => jsonResponse({ error: "Rate limit exceeded: too many requests." }, 429, { "retry-after": "0" }));

    const id = await submit({
      operation: "video.generate",
      params: { prompt: "a paper boat drifts", duration: 5, output: "boat.mp4" },
      routing: { prefer: ["grok", "runway"] },
    });
    expect(job(id).provider).toBe("grok");
    await run();
    expect(job(id)).toMatchObject({ state: "waiting_external", provider: "runway" });
    await run();

    const done = job(id);
    expect(done.state).toBe("completed");
    expect(net.to("api.x.ai").filter((r) => r.method === "POST")).toHaveLength(1);
    expect(sim.counts.runway.submits).toBe(1);
    expect(done.history.filter((h) => h.reason === "fallback")).toEqual([expect.objectContaining({ from: "submitting", to: "queued", attempt: 2 })]);
    expect(done.routing?.fallback).toEqual([expect.objectContaining({ from: "grok", to: "runway", kind: "rate-limit", outcome: "taken" })]);
    expect(done.receipt?.routing).toEqual(done.routing);
    expectValidReceipt(done.receipt);
  });
});

describe("the decision a job records", () => {
  it("stores on a routed job the decision validate returns for the same request, and copies it to the receipt", async () => {
    const request = image({ policy: "cheapest", execution: "cloud_only" });
    const validated = await validateOperation(request, { cwd: project, via: "cli", stateDir });
    if (!validated.ok) throw new Error(validated.failure.error);

    const id = await submit(request);
    const submitted = job(id);
    expect(submitted.routing).toEqual(validated.validated.routing);
    expect(submitted.provider).toBe(validated.validated.provider);
    expect(store.events(id).find((e) => e.type === "routing_decided")?.data).toMatchObject({
      policy: "cheapest",
      winner: validated.validated.routing.winner,
    });

    await run();
    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.routing).toEqual(validated.validated.routing);
    expect(done.receipt?.routing).toEqual(validated.validated.routing);
    expectValidReceipt(done.receipt);
  });

  it("carries the routing member over the runtime's loopback submit, and refuses a malformed one there", async () => {
    const runtimeState = join(root, "runtime-state");
    const runtime = await startRuntime({ stateDir: runtimeState, pollIntervalMs: 60_000 });
    try {
      const request = image({ policy: "cheapest" });
      const validated = await validateOperation(request, { cwd: project, via: "cli", stateDir: runtimeState });
      if (!validated.ok) throw new Error(validated.failure.error);
      const submitted = await executeJobSubmit({ stateDir: runtimeState, operation: "image.generate", params: request.params, routing: request.routing, cwd: project, via: "cli" });
      if (!submitted.success) throw new Error(submitted.error);
      expect(submitted.job.request.routing).toEqual({ policy: "cheapest" });
      expect(submitted.job.routing).toEqual(validated.validated.routing);

      const bad = await executeJobSubmit({ stateDir: runtimeState, operation: "image.generate", params: { ...request.params, output: "other.png" }, routing: { execution: "edge" } as unknown as RoutingRequest, cwd: project, via: "cli" });
      expect(bad.success).toBe(false);
      if (!bad.success) expect(bad.failure.code).toBe("USAGE_ERROR");
      expect(runtime.store.listJobs()).toHaveLength(1);
    } finally {
      runtime.abandon();
    }
  });

  it("refuses a malformed routing member at submit and creates no job", async () => {
    const refused = await engine.submit({ operation: "image.generate", params: image().params, cwd: project, via: "cli", routing: { policy: "fastest" } as unknown as RoutingRequest });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.failure.code).toBe("USAGE_ERROR");
    expect(store.listJobs()).toHaveLength(0);
    expect(net.requests).toHaveLength(0);
  });
});
