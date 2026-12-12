/**
 * Each attempt's reservation follows the job to its end, on the fake
 * provider network through the real provider classes. Completed settles it
 * (confirmed at the reported charge, committed at the estimate otherwise);
 * a failure the provider confirms with no charge, a cancel before the
 * start or one the provider confirms, and a request refused at dispatch
 * release it; unknown_external_state keeps it held; a retry takes a new
 * one, and is refused when it does not fit. Receipts carry the policy
 * decision, the reservation and the cost status, and validate against
 * receipt.schema.json. An unpriced request stays `unknown` on the job and
 * in its receipt, with no amount.
 *
 * The catalog prices Grok; Runway is priced here through a test seam on
 * `expectedVideoCostUsd` (the catalog is not changed), so a priced job can
 * also be cancelled at the provider, and the same seam makes a request
 * unpriced.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../commands/_shared/video-jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/_shared/video-jobs.js")>();
  return { ...actual, expectedVideoCostUsd: vi.fn(actual.expectedVideoCostUsd) };
});

import { expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import { estimateOperation } from "../execution/execute.js";
import { journalPath } from "../jobs/paths.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { formatUsd, fromEstimatorUsd, parseUsd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

const actualExpectedCost = (await vi.importActual<typeof import("../commands/_shared/video-jobs.js")>("../commands/_shared/video-jobs.js")).expectedVideoCostUsd;

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
let grokEstimate: string;
const savedEnv = { ...process.env };

const LIMIT = "100.00";
const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };
const RUNWAY = { provider: "runway", prompt: "a paper kite climbs", duration: 5 };
/** What the seam prices a Runway request at. */
const RUNWAY_PRICE = 0.5;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-settle-"));
  stateDir = join(root, "state");
  project = join(root, "film");
  mkdirSync(project);
  Object.assign(process.env, { XAI_API_KEY: "test-xai", RUNWAY_API_SECRET: "test-runway", VIBE_TAKES: "off" });
  vi.mocked(expectedVideoCostUsd).mockImplementation(async (provider, request) =>
    provider === "runway" ? RUNWAY_PRICE : actualExpectedCost(provider, request),
  );
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
  setPolicy({ maxSpendUsd: LIMIT });
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd: project, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  grokEstimate = estimated.estimate.estimate.usd;
});

afterEach(() => {
  engine.halt();
  store.close();
  net.uninstall();
  vi.mocked(expectedVideoCostUsd).mockImplementation(actualExpectedCost);
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

async function tick(): Promise<void> {
  await engine.tick();
  await engine.idle();
}

async function submit(params: Record<string, unknown>): Promise<string> {
  const submitted = await engine.submit({ operation: "video.generate", params, cwd: project, via: "cli" });
  if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
  await engine.idle();
  return submitted.job.id;
}

function job(id: string): Job {
  const found = store.getJob(id);
  if (!found) throw new Error(`no job ${id}`);
  return found;
}

function expectValidReceipt(done: Job): void {
  expect(validateReceipt(done.receipt)).toBe(true);
  expect(validateReceipt.errors ?? []).toEqual([]);
}

describe("AC-8: settlement per terminal state", () => {
  it("completed with a reported charge settles as confirmed at that charge", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await submit(GROK);
    expect(job(id).reservation).toEqual({ usd: grokEstimate, state: "reserved" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: grokEstimate, settled: "0.00" });
    await tick();

    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.receipt?.cost).toMatchObject({ basis: "reported", verified: true });
    const charged = formatUsd(fromEstimatorUsd(done.receipt!.cost.usd));
    expect(done.reservation).toEqual({ usd: grokEstimate, state: "confirmed" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: charged });
    // AC-9: the receipt records the decision, the reservation and the final cost status.
    expect(done.receipt?.accounting).toEqual({
      policy: { outcome: "allowed", rules: expect.any(Array) },
      reservation: { usd: grokEstimate, state: "confirmed" },
      cost: { status: "confirmed", usd: charged, basis: "reported" },
    });
    expectValidReceipt(done);
    expect(store.events(id).map((e) => e.type)).toEqual(expect.arrayContaining(["policy_decided", "reserved", "settled"]));
  });

  it("completed with no reported charge settles as committed at the estimate", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0, reportUsage: false });
    const id = await submit(GROK);
    await tick();
    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.receipt?.cost.basis).toBe("estimate");
    expect(done.reservation).toEqual({ usd: grokEstimate, state: "committed" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: grokEstimate });
    expect(done.receipt?.accounting).toMatchObject({
      reservation: { usd: grokEstimate, state: "committed" },
      cost: { status: "committed", usd: grokEstimate, basis: "estimate" },
    });
    expectValidReceipt(done);
  });

  it("a failure the provider confirms with no charge releases the reservation", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0, outcome: "failed" });
    const id = await submit(GROK);
    await tick();
    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.reservation).toEqual({ usd: grokEstimate, state: "released" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: "0.00" });
  });

  it("a cancel before the job started releases the reservation", async () => {
    engine.halt();
    engine = createJobEngine({ store, stateDir, concurrency: 1, pollIntervalMs: 1000 });
    simulateAsyncVideoProvider(net, { held: true });
    await submit(GROK);
    const queued = await submit({ ...GROK, prompt: "a second boat" });
    expect(job(queued).state).toBe("queued");
    expect(store.budget(LIMIT).reserved).toBe(formatUsd(parseUsd(grokEstimate) * 2n));

    const cancelled = await engine.cancel(queued);
    if (!cancelled.ok) throw new Error(cancelled.failure.error);
    expect(cancelled.job.state).toBe("cancelled");
    expect(cancelled.job.reservation).toEqual({ usd: grokEstimate, state: "released" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: grokEstimate, settled: "0.00" });
  });

  it("a cancel the provider confirms releases the reservation; until then it stays held", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true, cancel: "ok" });
    const id = await submit(RUNWAY);
    const price = formatUsd(fromEstimatorUsd(RUNWAY_PRICE));
    expect(job(id).reservation).toEqual({ usd: price, state: "reserved" });

    const requested = await engine.cancel(id);
    if (!requested.ok) throw new Error(requested.failure.error);
    expect(requested.job.state).toBe("cancel_requested");
    expect(store.budget(LIMIT).reserved).toBe(price);

    await tick();
    const cancelled = job(id);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.reservation).toEqual({ usd: price, state: "released" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: "0.00" });
    expect(sim.counts.runway.cancels).toBe(1);
  });

  it("a request the policy refuses at dispatch fails, releases its reservation and sends nothing", async () => {
    setPolicy({ maxSpendUsd: LIMIT, approvalThresholdUsd: "0.01" });
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await submit(GROK);
    expect(job(id).state).toBe("waiting_approval");
    // The policy changes while the job waits.
    setPolicy({ maxSpendUsd: LIMIT, approvalThresholdUsd: "0.01", allowedProviders: ["runway"] });
    const approved = await engine.approve(id, "cli");
    if (!approved.ok) throw new Error(approved.failure.error);
    await engine.idle();

    const failed = job(id);
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe("POLICY_DENIED");
    expect(failed.reservation).toEqual({ usd: grokEstimate, state: "released" });
    expect(sim.counts.grok.submits).toBe(0);
    expect(net.requests).toHaveLength(0);
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: "0.00" });
  });

  it("unknown_external_state keeps the reservation held", async () => {
    const sim = simulateAsyncVideoProvider(net, { submit: "timeout-after-accept" });
    const id = await submit(GROK);
    const unknown = job(id);
    expect(unknown.state).toBe("unknown_external_state");
    expect(unknown.reservation).toEqual({ usd: grokEstimate, state: "reserved" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: grokEstimate, settled: "0.00" });
    expect(sim.counts.grok.submits).toBe(1);

    // Recovery leaves it as it is.
    await engine.recover();
    expect(store.budget(LIMIT)).toMatchObject({ reserved: grokEstimate, settled: "0.00" });
  });
});

describe("AC-8: retries and reservations", () => {
  it("an acknowledged retry commits the hold the unknown submit kept and takes a new reservation", async () => {
    simulateAsyncVideoProvider(net, { submit: "timeout-after-accept" });
    const id = await submit(GROK);
    expect(job(id).state).toBe("unknown_external_state");

    const retried = await engine.retry(id, { acknowledgeUnknown: true });
    if (!retried.ok) throw new Error(retried.failure.error);
    await engine.idle();
    const again = job(id);
    expect(again.attempts).toBe(2);
    expect(again.reservation?.usd).toBe(grokEstimate);
    expect(store.budget(LIMIT)).toMatchObject({ settled: grokEstimate, reserved: grokEstimate });
    const types = store.events(id).map((e) => e.type);
    expect(types.lastIndexOf("settled")).toBeLessThan(types.lastIndexOf("reserved"));
  });

  it("a retry of a failed job takes a new reservation", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0, outcome: "failed" });
    const id = await submit(GROK);
    await tick();
    expect(job(id).reservation?.state).toBe("released");

    const retried = await engine.retry(id);
    if (!retried.ok) throw new Error(retried.failure.error);
    expect(job(id).attempts).toBe(2);
    expect(store.budget(LIMIT).reserved).toBe(grokEstimate);
  });

  it("refuses a retry whose new reservation does not fit with BUDGET_EXCEEDED and writes nothing", async () => {
    const limit = formatUsd((parseUsd(grokEstimate) * 3n) / 2n);
    setPolicy({ maxSpendUsd: limit });
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0, outcome: "failed" });
    const first = await submit(GROK);
    await tick();
    expect(job(first).state).toBe("failed");
    // A second job now holds most of the budget.
    const second = await submit({ ...GROK, prompt: "a second boat" });
    expect(job(second).reservation?.state).toBe("reserved");

    const bytes = readFileSync(journalPath(stateDir));
    const retried = await engine.retry(first);
    expect(retried.ok ? "retried" : retried.failure.code).toBe("BUDGET_EXCEEDED");
    if (!retried.ok) expect(retried.failure.data).toMatchObject({ estimateUsd: grokEstimate, limitUsd: limit });
    expect(readFileSync(journalPath(stateDir)).equals(bytes)).toBe(true);
    expect(job(first)).toMatchObject({ state: "failed", attempts: 1 });
    expect(sim.counts.grok.submits).toBe(2);
  });
});

describe("AC-5: an unpriced request", () => {
  it("is estimated as unknown on the job and in its receipt, with no amount and no reservation", async () => {
    setPolicy({ maxSpendUsd: LIMIT, unknownCost: "allow" });
    vi.mocked(expectedVideoCostUsd).mockResolvedValue(undefined);
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0, reportUsage: false });
    const id = await submit(RUNWAY);
    const accepted = job(id);
    expect(accepted.estimate).toMatchObject({ status: "unknown" });
    expect(accepted.estimate).not.toHaveProperty("usd");
    expect(accepted.reservation ?? null).toBeNull();
    await tick();

    const done = job(id);
    expect(done.state).toBe("completed");
    expect(done.receipt?.accounting?.cost.status).toBe("unknown");
    expect(done.receipt?.accounting?.cost).not.toHaveProperty("usd");
    expect(done.receipt?.accounting?.reservation).toBeNull();
    expectValidReceipt(done);
  });

  it("is refused with POLICY_DENIED rule unknown_cost before any provider request when the policy forbids it", async () => {
    setPolicy({ maxSpendUsd: LIMIT, unknownCost: "deny" });
    vi.mocked(expectedVideoCostUsd).mockResolvedValue(undefined);
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const submitted = await engine.submit({ operation: "video.generate", params: RUNWAY, cwd: project, via: "cli" });
    expect(submitted.ok).toBe(false);
    if (!submitted.ok) {
      expect(submitted.failure.code).toBe("POLICY_DENIED");
      expect(submitted.failure.data?.rule).toBe("unknown_cost");
    }
    expect(store.listJobs()).toEqual([]);
    expect(net.requests).toHaveLength(0);
  });
});
