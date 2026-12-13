/**
 * A workflow run's own budget in the job engine, on the fake provider
 * network through the real Grok provider class (only `fetch` is faked).
 * Jobs a workflow step submits are tagged with the run and step, and their
 * catalog estimates are reserved under the run's budget in the same store
 * commit that creates them, with or without a policy spend limit: the job
 * that would cross the run's budget is refused with BUDGET_EXCEEDED (scope
 * `workflow`) and never sent, concurrent submits cannot jointly exceed it,
 * settling closes the run's holds, and a retry re-reserves under the budget
 * the stored run record declares. The engine tells a listener when a job
 * changed, and the runtime's wire `submit` does not take a workflow tag.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import type { WorkflowRunRecord } from "../jobs/workflow-runs.js";
import type { BudgetSnapshot } from "../policy/accounting.js";
import { add, compare, formatUsd, parseUsd, type Usd } from "../policy/money.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { callRuntime } from "./client.js";
import { createJobEngine, type JobEngine, type JobSubmitInput } from "./engine.js";
import { startRuntime } from "./runtime.js";

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine | undefined;
const savedEnv = { ...process.env };

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };
const RUN = "wf_budget_test";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-wf-budget-"));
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
  engine = undefined;
  store.close();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
}

/** The catalog estimate of one Grok job, in micro-dollars: the figure each step reserves. */
async function grokEstimate(): Promise<Usd> {
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd: project, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  return parseUsd(estimated.estimate.estimate.usd);
}

function putRun(budgetUsd: string | null): WorkflowRunRecord {
  const at = new Date().toISOString();
  return store.putWorkflowRun({
    id: RUN,
    name: "budget test",
    version: "1",
    status: "running",
    definition: {},
    inputs: {},
    definitionHash: "00".repeat(32),
    sourcePath: null,
    cwd: project,
    via: "cli",
    budgetUsd,
    parallelism: 4,
    steps: {},
    createdAt: at,
    updatedAt: at,
  });
}

function step(stepId: string, budgetUsd: string | null): JobSubmitInput {
  return {
    operation: "video.generate",
    params: { ...GROK, prompt: `${GROK.prompt}, step ${stepId}` },
    cwd: project,
    via: "cli",
    workflow: { runId: RUN, stepId, budgetUsd },
  };
}

function within(snapshot: BudgetSnapshot, limit: string): boolean {
  return compare(add(parseUsd(snapshot.reserved), parseUsd(snapshot.settled)), parseUsd(limit)) <= 0;
}

async function tick(): Promise<void> {
  await engine!.tick();
  await engine!.idle();
}

describe("a workflow run's budget", () => {
  it("refuses the step that would cross it, before any request, while the shared limit alone would allow it", async () => {
    const per = await grokEstimate();
    const budget = formatUsd(per * 2n + per / 2n);
    setPolicy({ maxSpendUsd: "100.00" });
    putRun(budget);
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { held: true, reportUsage: false });

    const a = await engine.submit(step("a", budget));
    const b = await engine.submit(step("b", budget));
    if (!a.ok || !b.ok) throw new Error("the first two steps fit");
    await engine.idle();
    const c = await engine.submit(step("c", budget));
    await engine.idle();

    expect(c.ok).toBe(false);
    if (c.ok) return;
    expect(c.failure.code).toBe("BUDGET_EXCEEDED");
    expect(c.failure.data).toMatchObject({
      scope: "workflow",
      runId: RUN,
      estimateUsd: formatUsd(per),
      remainingUsd: formatUsd(per / 2n),
      limitUsd: budget,
      operation: "video.generate",
    });
    expect(c.failure.error).toContain(`workflow run ${RUN}`);
    // The crossing step was never sent and left no job.
    expect(sim.counts.grok.submits).toBe(2);
    expect(store.listJobs().map((job) => job.workflow?.stepId).sort()).toEqual(["a", "b"]);
    expect(a.job.workflow).toEqual({ runId: RUN, stepId: "a" });
    expect(store.groupBudget(RUN, budget)).toEqual({ limit: budget, reserved: formatUsd(per * 2n), settled: "0.00", remaining: formatUsd(per / 2n) });
    expect(store.budget("100.00")).toMatchObject({ reserved: formatUsd(per * 2n), settled: "0.00" });
  });

  it("reserves under the run's budget when the policy sets no spend limit, and refuses with no policy at all", async () => {
    const per = await grokEstimate();
    const budget = formatUsd(per);
    putRun(budget);
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { held: true });

    const a = await engine.submit(step("a", budget));
    if (!a.ok) throw new Error(a.failure.error);
    expect(a.job.reservation).toEqual({ usd: formatUsd(per), state: "reserved" });
    expect(store.events(a.job.id).find((e) => e.type === "reserved")?.data).toEqual({ usd: formatUsd(per), group: { id: RUN, limit: budget } });
    const b = await engine.submit(step("b", budget));
    expect(b.ok ? "accepted" : b.failure.data?.scope).toBe("workflow");
    await engine.idle();
    expect(sim.counts.grok.submits).toBe(1);

    // A run with no budget reserves nothing when the policy sets no limit either, as before workflows.
    const free = await engine.submit({ ...step("c", null), workflow: { runId: "wf_unbudgeted", stepId: "c", budgetUsd: null } });
    if (!free.ok) throw new Error(free.failure.error);
    expect(free.job.reservation).toBeUndefined();
    expect(free.job.workflow).toEqual({ runId: "wf_unbudgeted", stepId: "c" });
  });

  it("reports a refusal by the shared limit of a run's step with scope shared", async () => {
    const per = await grokEstimate();
    setPolicy({ maxSpendUsd: formatUsd(per / 2n) });
    putRun("100.00");
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { held: true });
    const refused = await engine.submit(step("a", "100.00"));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.failure.code).toBe("BUDGET_EXCEEDED");
    expect(refused.failure.data).toMatchObject({ scope: "shared", runId: RUN, limitUsd: formatUsd(per / 2n) });
    expect(sim.counts.grok.submits).toBe(0);
  });

  it("lets concurrent steps take only what fits: two steps that fit alone cannot both take the last of the budget", async () => {
    const per = await grokEstimate();
    // Room for one step and a half: of two steps submitted at once, one fits.
    const budget = formatUsd(per + per / 2n);
    putRun(budget);
    const observed: BudgetSnapshot[] = [];
    const observe = (): void => {
      observed.push(store.groupBudget(RUN, budget));
    };
    engine = createJobEngine({ store, stateDir, concurrency: 8, pollIntervalMs: 1000, hooks: { onAccepted: observe } });
    const sim = simulateAsyncVideoProvider(net, { held: true, reportUsage: false });

    const results = await Promise.all(["a", "b", "c", "d"].map((id) => engine!.submit(step(id, budget))));
    observe();
    await engine.idle();
    observe();

    const accepted = results.filter((r) => r.ok);
    const refused = results.flatMap((r) => (r.ok ? [] : [r.failure]));
    expect(accepted).toHaveLength(1);
    expect(refused.map((f) => [f.code, f.data?.scope])).toEqual(Array(3).fill(["BUDGET_EXCEEDED", "workflow"]));
    expect(sim.counts.grok.submits).toBe(1);
    expect(store.listJobs()).toHaveLength(1);
    for (const snapshot of observed) expect(within(snapshot, budget)).toBe(true);
  });

  it("closes the run's holds when its jobs settle or release, amounts as decimal strings", async () => {
    const per = await grokEstimate();
    const budget = "10.00";
    putRun(budget);
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { held: true, reportUsage: false });

    for (const id of ["a", "b"]) {
      const submitted = await engine.submit(step(id, budget));
      if (!submitted.ok) throw new Error(submitted.failure.error);
    }
    await engine.idle();
    expect(store.groupBudget(RUN, budget)).toEqual({ limit: budget, reserved: formatUsd(per * 2n), settled: "0.00", remaining: formatUsd(parseUsd(budget) - per * 2n) });

    sim.release();
    await tick();
    await tick();
    const done = store.listJobs();
    expect(done.map((job) => job.state)).toEqual(["completed", "completed"]);
    expect(done.every((job) => job.reservation?.state === "committed")).toBe(true);
    const snapshot = store.groupBudget(RUN, budget);
    expect(snapshot).toEqual({ limit: budget, reserved: "0.00", settled: formatUsd(per * 2n), remaining: formatUsd(parseUsd(budget) - per * 2n) });
    for (const value of Object.values(snapshot)) expect(typeof value).toBe("string");
  });

  it("re-reserves a retry under the budget the stored run record declares", async () => {
    const per = await grokEstimate();
    putRun("10.00");
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
    const sim = simulateAsyncVideoProvider(net, { outcome: "failed" });

    const submitted = await engine.submit(step("a", "10.00"));
    if (!submitted.ok) throw new Error(submitted.failure.error);
    const id = submitted.job.id;
    await engine.idle();
    await tick();
    await tick();
    expect(store.getJob(id)).toMatchObject({ state: "failed", reservation: { state: "released" } });
    expect(store.groupBudget(RUN)).toMatchObject({ reserved: "0.00", settled: "0.00" });

    // The run's budget is read from its record at retry: lowered below the estimate, the retry is refused.
    putRun(formatUsd(per / 2n));
    const refused = await engine.retry(id);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.failure.code).toBe("BUDGET_EXCEEDED");
    expect(refused.failure.data).toMatchObject({ scope: "workflow", runId: RUN, limitUsd: formatUsd(per / 2n) });
    expect(store.getJob(id)!.state).toBe("failed");
    expect(sim.counts.grok.submits).toBe(1);

    putRun("10.00");
    const retried = await engine.retry(id);
    if (!retried.ok) throw new Error(retried.failure.error);
    expect(retried.job.reservation).toEqual({ usd: formatUsd(per), state: "reserved" });
    expect(retried.job.workflow).toEqual({ runId: RUN, stepId: "a" });
    const reserved = store.events(id).filter((e) => e.type === "reserved").at(-1);
    expect(reserved?.data).toEqual({ usd: formatUsd(per), group: { id: RUN, limit: "10.00" } });
    expect(store.groupBudget(RUN, "10.00")).toMatchObject({ reserved: formatUsd(per) });
  });
});

describe("job change notifications", () => {
  it("calls onJobChange when a task finishes and after approve, reject, cancel and retry", async () => {
    setPolicy({ approvalThresholdUsd: "0.01" });
    let changes = 0;
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000, onJobChange: () => (changes += 1) });
    simulateAsyncVideoProvider(net, { outcome: "failed" });

    const waiting: Job[] = [];
    for (const prompt of ["one", "two", "three"]) {
      const submitted = await engine.submit({ operation: "video.generate", params: { ...GROK, prompt }, cwd: project, via: "cli" });
      if (!submitted.ok) throw new Error(submitted.failure.error);
      expect(submitted.job.state).toBe("waiting_approval");
      waiting.push(submitted.job);
    }
    await engine.idle();
    expect(changes).toBe(0);

    await engine.reject(waiting[0].id, "cli");
    expect(changes).toBe(1);
    await engine.cancel(waiting[1].id);
    expect(changes).toBe(2);
    // A refused call changed nothing and tells nobody.
    expect((await engine.approve(waiting[2].id, "mcp")).ok).toBe(false);
    expect((await engine.cancel("job_missing")).ok).toBe(false);
    expect(changes).toBe(2);

    await engine.approve(waiting[2].id, "cli");
    expect(changes).toBe(3);
    await engine.idle();
    // The submit task finished.
    expect(changes).toBeGreaterThanOrEqual(4);
    await tick();
    await tick();
    expect(store.getJob(waiting[2].id)!.state).toBe("failed");

    const before = changes;
    const retried = await engine.retry(waiting[2].id);
    if (!retried.ok) throw new Error(retried.failure.error);
    expect(changes).toBeGreaterThan(before);
  });

  it("keeps working when the listener throws", async () => {
    engine = createJobEngine({
      store,
      stateDir,
      concurrency: 4,
      pollIntervalMs: 1000,
      onJobChange: () => {
        throw new Error("listener broke");
      },
    });
    const done = await engine.submit({ operation: "image.generate", params: { provider: "mock", prompt: "a kite", width: 64, height: 64, output: "kite.png" }, cwd: project, via: "cli" });
    if (!done.ok) throw new Error(done.failure.error);
    await engine.idle();
    expect(store.getJob(done.job.id)!.state).toBe("completed");
  });
});

describe("the runtime's wire submit", () => {
  it("does not take a workflow tag or a run budget from a client", async () => {
    store.close();
    const runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    try {
      const called = await callRuntime(stateDir, "submit", {
        operation: "image.generate",
        params: { provider: "mock", prompt: "a kite", width: 64, height: 64, output: "kite.png" },
        cwd: project,
        via: "cli",
        workflow: { runId: RUN, stepId: "a", budgetUsd: "0.00" },
      });
      if (!called.ok) throw new Error(called.failure.error);
      const job = (called.result as { job: Job }).job;
      expect(job.workflow).toBeUndefined();
      await runtime.engine.idle();
      expect(runtime.store.getJob(job.id)!.workflow).toBeUndefined();
    } finally {
      await runtime.stop();
      store = openJobStore(stateDir);
    }
  });
});
