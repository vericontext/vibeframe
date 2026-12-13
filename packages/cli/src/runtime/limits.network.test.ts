/**
 * The policy's maximum attempts and maximum duration, enforced by the
 * runtime on the fake provider network. A retry past the maximum attempts
 * is refused with POLICY_DENIED rule max_attempts, writes nothing and sends
 * nothing. A job whose current attempt runs past the maximum duration (on
 * the engine's injected clock, never on real waiting) is ended with a
 * structured error naming max_duration: one the provider cannot cancel
 * fails with its reservation committed, since the provider may still bill
 * it; one the provider cancels keeps its reservation until a poll confirms
 * the cancel. A job that waits for approval is not timed.
 *
 * Runway is priced through a test seam on `expectedVideoCostUsd` (the
 * catalog is not changed), so a priced job can be cancelled at the provider.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../commands/_shared/video-jobs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../commands/_shared/video-jobs.js")>();
  return { ...actual, expectedVideoCostUsd: vi.fn(actual.expectedVideoCostUsd) };
});

import { expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import { estimateOperation } from "../execution/execute.js";
import { journalPath } from "../jobs/paths.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { formatUsd, fromEstimatorUsd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";

const actualExpectedCost = (await vi.importActual<typeof import("../commands/_shared/video-jobs.js")>("../commands/_shared/video-jobs.js")).expectedVideoCostUsd;

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
let grokEstimate: string;
/** How far the engine's clock runs ahead of real time. */
let ahead = 0;
const savedEnv = { ...process.env };

const LIMIT = "100.00";
const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };
const RUNWAY = { provider: "runway", prompt: "a paper kite climbs", duration: 5 };
const RUNWAY_PRICE = 0.5;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-limits-"));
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
  ahead = 0;
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000, now: () => new Date(Date.now() + ahead) });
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

describe("AC-10: maximum attempts", () => {
  it("refuses a retry past the maximum with POLICY_DENIED rule max_attempts, writing nothing and sending nothing", async () => {
    setPolicy({ maxSpendUsd: LIMIT, maxAttempts: 1 });
    const sim = simulateAsyncVideoProvider(net, { submit: "timeout-after-accept" });
    const id = await submit(GROK);
    expect(job(id).state).toBe("unknown_external_state");
    expect(sim.counts.grok.submits).toBe(1);

    const bytes = readFileSync(journalPath(stateDir));
    const requests = net.requests.length;
    // Refused before the acknowledgement is even asked for, and with it.
    for (const options of [{}, { acknowledgeUnknown: true }]) {
      const retried = await engine.retry(id, options);
      expect(retried.ok).toBe(false);
      if (!retried.ok) {
        expect(retried.failure.code).toBe("POLICY_DENIED");
        expect(retried.failure.data).toMatchObject({ rule: "max_attempts", maxAttempts: 1, attempts: 2, jobId: id });
      }
    }
    await engine.idle();
    expect(readFileSync(journalPath(stateDir)).equals(bytes)).toBe(true);
    expect(net.requests).toHaveLength(requests);
    expect(sim.counts.grok.submits).toBe(1);
    expect(job(id)).toMatchObject({ state: "unknown_external_state", attempts: 1 });
  });

  it("allows retries up to the maximum and refuses the next one", async () => {
    setPolicy({ maxSpendUsd: LIMIT, maxAttempts: 2 });
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0, outcome: "failed" });
    const id = await submit(GROK);
    await tick();
    expect(job(id).state).toBe("failed");

    const second = await engine.retry(id);
    if (!second.ok) throw new Error(second.failure.error);
    await engine.idle();
    await tick();
    expect(job(id)).toMatchObject({ state: "failed", attempts: 2 });
    expect(sim.counts.grok.submits).toBe(2);

    const third = await engine.retry(id);
    expect(third.ok ? "retried" : `${third.failure.code}:${String(third.failure.data?.rule)}`).toBe("POLICY_DENIED:max_attempts");
    await engine.idle();
    expect(sim.counts.grok.submits).toBe(2);
  });
});

describe("AC-10: maximum duration", () => {
  it("fails a job the provider cannot cancel with max_duration and commits its reservation instead of releasing it", async () => {
    setPolicy({ maxSpendUsd: LIMIT, maxDurationSeconds: 60 });
    const sim = simulateAsyncVideoProvider(net, { held: true });
    const id = await submit(GROK);
    expect(job(id).state).toBe("waiting_external");

    ahead = 30_000;
    await tick();
    expect(job(id).state).toBe("waiting_external");

    ahead = 61_000;
    await tick();
    const ended = job(id);
    expect(ended.state).toBe("failed");
    expect(ended.error?.code).toBe("POLICY_DENIED");
    expect(ended.error?.message).toContain("max_duration");
    expect(ended.reservation).toEqual({ usd: grokEstimate, state: "committed" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: grokEstimate });
    expect(store.events(id).find((e) => e.type === "policy_enforced")?.data).toMatchObject({ rule: "max_duration", maxDurationSeconds: 60 });
    expect(sim.counts.grok.submits).toBe(1);
  });

  it("cancels a job the provider can cancel and releases its reservation only once the cancel is confirmed", async () => {
    setPolicy({ maxSpendUsd: LIMIT, maxDurationSeconds: 60 });
    const sim = simulateAsyncVideoProvider(net, { held: true, cancel: "ok" });
    const id = await submit(RUNWAY);
    const price = formatUsd(fromEstimatorUsd(RUNWAY_PRICE));

    ahead = 61_000;
    await tick();
    const requested = job(id);
    expect(requested.state).toBe("cancel_requested");
    expect(requested.error?.message).toContain("max_duration");
    expect(requested.reservation).toEqual({ usd: price, state: "reserved" });
    expect(sim.counts.runway.cancels).toBe(1);

    await tick();
    const cancelled = job(id);
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.error?.code).toBe("POLICY_DENIED");
    expect(cancelled.reservation).toEqual({ usd: price, state: "released" });
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: "0.00" });
  });

  it("does not time a job that waits for approval", async () => {
    setPolicy({ maxSpendUsd: LIMIT, maxDurationSeconds: 60, approvalThresholdUsd: "0.01" });
    simulateAsyncVideoProvider(net, { held: true });
    const id = await submit(GROK);
    expect(job(id).state).toBe("waiting_approval");
    ahead = 3_600_000;
    await tick();
    expect(job(id).state).toBe("waiting_approval");
    expect(job(id).reservation?.state).toBe("reserved");
    expect(net.requests).toHaveLength(0);
  });
});

describe("approval decided again at dispatch", () => {
  it("does not dispatch a queued job the policy now holds for approval, and sends nothing", async () => {
    simulateAsyncVideoProvider(net, { held: true });
    // Queued under a policy with no threshold (or before the runtime restarted), then the policy changed.
    const queued = store.createJob({ request: { operation: "video.generate", params: GROK, cwd: project, via: "cli" }, provider: "grok", policy: { outcome: "allowed", rules: [] } });
    setPolicy({ maxSpendUsd: LIMIT, approvalThresholdUsd: "0.01" });
    await tick();
    const ended = job(queued.id);
    expect(ended.state).toBe("failed");
    expect(ended.error?.code).toBe("APPROVAL_REQUIRED");
    expect(net.requests).toHaveLength(0);
  });
});

describe("maximum duration of a sync job", () => {
  it("keeps a sync job that max_duration ended failed, and records the result its run still produced", async () => {
    setPolicy({ maxDurationSeconds: 60 });
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const slow = createJobEngine({ store, stateDir, concurrency: 1, pollIntervalMs: 1000, now: () => new Date(Date.now() + ahead), hooks: { beforeRun: () => held } });
    try {
      const params = { provider: "mock", prompt: "card", width: 32, height: 18, output: "late.png" };
      const submitted = await slow.submit({ operation: "image.generate", params, cwd: project, via: "cli" });
      if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
      const id = submitted.job.id;
      expect(job(id).state).toBe("running");

      ahead = 61_000;
      await slow.tick();
      expect(job(id).state).toBe("failed");

      release();
      await slow.idle();
      const ended = job(id);
      expect(ended.state).toBe("failed");
      expect(ended.error?.message).toContain("max_duration");
      expect(existsSync(join(project, "late.png"))).toBe(true);
      expect(ended.artifacts?.map((a) => a.path)).toEqual([join(project, "late.png")]);
      expect(store.events(id).find((e) => e.type === "late_result")?.data).toMatchObject({ status: "completed" });
    } finally {
      slow.halt();
    }
  });
});

describe("the charge of a late sync run", () => {
  it("keeps the estimate committed when a paid sync run that max_duration ended finishes with only an estimate", async () => {
    process.env.OPENAI_API_KEY = "test-openai";
    delete process.env.VIBE_TAKES;
    setPolicy({ maxSpendUsd: LIMIT, maxDurationSeconds: 60 });
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const slow = createJobEngine({ store, stateDir, concurrency: 1, pollIntervalMs: 1000, now: () => new Date(Date.now() + ahead), hooks: { beforeRun: () => held } });
    try {
      const submitted = await slow.submit({ operation: "image.generate", params: { provider: "openai", prompt: "a title card", output: "paid.png" }, cwd: project, via: "cli" });
      if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
      const id = submitted.job.id;
      const committed = job(id).reservation?.usd;
      expect(committed).toBeDefined();
      ahead = 61_000;
      await slow.tick();
      release();
      await slow.idle();
      // Image providers report no usage: the late result carries an estimate, which adds nothing to the estimate already committed.
      expect((store.events(id).find((e) => e.type === "late_result")?.data?.cost as { basis: string }).basis).toBe("estimate");
      expect(job(id).reservation).toEqual({ usd: committed, state: "committed" });
      expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: committed });
    } finally {
      slow.halt();
    }
  });
});

describe("charges of unpriced work", () => {
  it("counts the reported charge of a job that reserved nothing toward settled spend", async () => {
    vi.mocked(expectedVideoCostUsd).mockImplementation(async () => undefined);
    setPolicy({ maxSpendUsd: LIMIT, unknownCost: "allow" });
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await submit(GROK);
    expect(job(id).reservation).toBeUndefined();
    await tick();
    await tick();
    expect(job(id).state).toBe("completed");
    const charged = formatUsd(fromEstimatorUsd(0.8125));
    expect(store.budget(LIMIT)).toMatchObject({ reserved: "0.00", settled: charged });
  });
});

describe("policy before estimate", () => {
  it("refuses a disallowed provider with POLICY_DENIED even when its estimator would refuse the request", async () => {
    vi.mocked(expectedVideoCostUsd).mockImplementation(async (provider, request) => {
      if (provider === "runway") throw new Error("runway cannot take this request");
      return actualExpectedCost(provider, request);
    });
    setPolicy({ allowedProviders: ["grok"] });
    const submitted = await engine.submit({ operation: "video.generate", params: RUNWAY, cwd: project, via: "cli" });
    expect(submitted.ok ? "submitted" : submitted.failure.code).toBe("POLICY_DENIED");
    expect(net.requests).toHaveLength(0);
  });
});
