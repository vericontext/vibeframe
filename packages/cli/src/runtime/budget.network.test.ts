/**
 * The shared budget under concurrent submits, on the fake provider network
 * through the real Grok provider class (only `fetch` is faked). Paid jobs
 * whose catalog estimates together exceed the policy's spend limit are
 * submitted at once: exactly the number that fit are accepted and sent to
 * the provider, the rest are refused with BUDGET_EXCEEDED before anything
 * is written, and reserved plus settled spend never exceeds the limit at
 * any point observed. The policy and budget executors (`vibe policy show`,
 * `vibe policy set`, `vibe budget show` and their MCP reads) report the
 * same figures as decimal strings.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import { journalPath, policyPath } from "../jobs/paths.js";
import { openJobStore, type JobStore } from "../jobs/store.js";
import type { BudgetSnapshot } from "../policy/accounting.js";
import { add, compare, formatUsd, parseUsd, type Usd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";
import { executeBudgetShow, executePolicySet, executePolicyShow } from "./executors.js";

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
const savedEnv = { ...process.env };

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-budget-net-"));
  stateDir = join(root, "state");
  project = join(root, "film");
  mkdirSync(project);
  process.env.XAI_API_KEY = "test-xai";
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
});

afterEach(() => {
  engine?.halt();
  store.close();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

/** The catalog estimate of one Grok job, in micro-dollars: the figure each job reserves. */
async function grokEstimate(): Promise<Usd> {
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd: project, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  return parseUsd(estimated.estimate.estimate.usd);
}

function within(snapshot: BudgetSnapshot, limit: string): boolean {
  return compare(add(parseUsd(snapshot.reserved), parseUsd(snapshot.settled)), parseUsd(limit)) <= 0;
}

async function tick(): Promise<void> {
  await engine.tick();
  await engine.idle();
}

describe("AC-1: concurrent jobs cannot overspend a shared budget", () => {
  it("dispatches exactly the jobs whose reservations fit, refuses the rest with BUDGET_EXCEEDED, and never holds more than the limit", async () => {
    const per = await grokEstimate();
    const fitting = 3;
    // Room for three reservations and half of a fourth.
    const limit = formatUsd(per * BigInt(fitting) + per / 2n);
    setPolicy({ maxSpendUsd: limit });

    const observed: BudgetSnapshot[] = [];
    const observe = (): void => {
      observed.push(store.budget(limit));
    };
    engine = createJobEngine({ store, stateDir, concurrency: 8, pollIntervalMs: 1000, hooks: { onAccepted: observe, beforeRun: observe } });
    // Finished jobs report no charge, so each settles at the estimate it reserved.
    const sim = simulateAsyncVideoProvider(net, { held: true, reportUsage: false });

    const submitted = 8;
    const results = await Promise.all(
      Array.from({ length: submitted }, (_, i) =>
        engine.submit({ operation: "video.generate", params: { ...GROK, prompt: `${GROK.prompt}, take ${i}` }, cwd: project, via: "cli" }),
      ),
    );
    observe();
    await engine.idle();
    observe();

    const accepted = results.filter((r) => r.ok);
    const refused = results.flatMap((r) => (r.ok ? [] : [r.failure]));
    expect(accepted).toHaveLength(fitting);
    expect(refused).toHaveLength(submitted - fitting);
    for (const failure of refused) {
      expect(failure.code).toBe("BUDGET_EXCEEDED");
      expect(failure.data).toMatchObject({ estimateUsd: formatUsd(per), remainingUsd: formatUsd(per / 2n), limitUsd: limit });
    }
    expect(sim.counts.grok.submits).toBe(fitting);
    expect(store.listJobs()).toHaveLength(fitting);
    expect(store.listJobs().every((job) => job.state === "waiting_external" && job.reservation?.state === "reserved")).toBe(true);
    expect(store.budget(limit)).toEqual({
      limit,
      reserved: formatUsd(per * BigInt(fitting)),
      settled: "0.00",
      remaining: formatUsd(per / 2n),
    });

    sim.release();
    await tick();
    observe();
    await tick();
    observe();
    expect(store.listJobs().map((job) => job.state)).toEqual(Array(fitting).fill("completed"));
    expect(store.budget(limit)).toMatchObject({ reserved: "0.00", settled: formatUsd(per * BigInt(fitting)) });

    // Settled spend still counts: a fourth job does not fit afterwards either.
    const late = await engine.submit({ operation: "video.generate", params: { ...GROK, prompt: "one more" }, cwd: project, via: "cli" });
    expect(late.ok ? "accepted" : late.failure.code).toBe("BUDGET_EXCEEDED");
    observe();
    expect(sim.counts.grok.submits).toBe(fitting);

    expect(observed.length).toBeGreaterThan(fitting);
    for (const snapshot of observed) expect(within(snapshot, limit)).toBe(true);
  });

  it("writes nothing for a refused submit", async () => {
    const per = await grokEstimate();
    setPolicy({ maxSpendUsd: formatUsd(per) });
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    simulateAsyncVideoProvider(net, { held: true });
    const first = await engine.submit({ operation: "video.generate", params: GROK, cwd: project, via: "cli" });
    expect(first.ok).toBe(true);
    await engine.idle();
    const bytes = readFileSync(journalPath(stateDir));
    const second = await engine.submit({ operation: "video.generate", params: { ...GROK, prompt: "another boat" }, cwd: project, via: "cli" });
    expect(second.ok ? "accepted" : second.failure.code).toBe("BUDGET_EXCEEDED");
    expect(readFileSync(journalPath(stateDir)).equals(bytes)).toBe(true);
  });
});

describe("AC-11: the policy and the budget, set once and read back", () => {
  it("shows the effective policy and budget figures that change as jobs reserve and settle", async () => {
    expect(executePolicyShow({ stateDir })).toMatchObject({ success: true, configured: false, policy: null, path: policyPath(stateDir) });
    const empty = await executeBudgetShow({ stateDir });
    if (!empty.success) throw new Error(empty.error);
    expect(empty.budget).toEqual({ limit: null, reserved: "0.00", settled: "0.00", remaining: null });

    const per = await grokEstimate();
    const set = executePolicySet({ stateDir, policy: JSON.stringify({ maxSpendUsd: "10.00", allowedProviders: ["grok"] }) });
    if (!set.success) throw new Error(set.error);
    expect(set.policy).toEqual({ maxSpendUsd: "10.00", allowedProviders: ["grok"] });
    expect(executePolicyShow({ stateDir })).toMatchObject({
      success: true,
      configured: true,
      policy: { maxSpendUsd: "10.00", allowedProviders: ["grok"] },
      effective: { unknownCost: "deny" },
    });

    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { held: true, reportUsage: false });
    const submitted = await engine.submit({ operation: "video.generate", params: GROK, cwd: project, via: "cli" });
    if (!submitted.ok) throw new Error(submitted.failure.error);
    await engine.idle();
    const reserved = await executeBudgetShow({ stateDir });
    if (!reserved.success) throw new Error(reserved.error);
    expect(reserved.budget).toEqual({ limit: "10.00", reserved: formatUsd(per), settled: "0.00", remaining: formatUsd(parseUsd("10") - per) });
    expect(engine.budget()).toEqual(reserved.budget);

    sim.release();
    await tick();
    await tick();
    const settled = await executeBudgetShow({ stateDir });
    if (!settled.success) throw new Error(settled.error);
    expect(settled.budget).toEqual({ limit: "10.00", reserved: "0.00", settled: formatUsd(per), remaining: formatUsd(parseUsd("10") - per) });
  });

  it("refuses an invalid policy with POLICY_INVALID and writes nothing", () => {
    for (const policy of [{ maxSpendUsd: 10 }, { maxSpendUsd: "-1" }, { allowedProviders: [] }, { surprise: true }, "{not json"]) {
      const result = executePolicySet({ stateDir, policy });
      expect(result.success ? "written" : result.failure.code).toBe("POLICY_INVALID");
    }
    expect(executePolicyShow({ stateDir })).toMatchObject({ success: true, configured: false });

    // A policy file broken by hand is reported, not treated as no policy.
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(policyPath(stateDir), "{ broken", { mode: 0o600 });
    const shown = executePolicyShow({ stateDir });
    expect(shown.success ? "read" : shown.failure.code).toBe("POLICY_INVALID");
  });
});
