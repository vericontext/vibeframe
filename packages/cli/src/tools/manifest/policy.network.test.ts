/**
 * The policy, budget, and approval MCP tools through the dispatcher,
 * against an in-process runtime on a temp state directory and the fake
 * provider network (a simulated Grok; no real provider is reached).
 *
 * policy_show and budget_show read what `vibe policy set` wrote, and the
 * budget's decimal strings move as a job submitted with job_submit
 * reserves its estimate and then settles it. job_approve and job_reject
 * reach only jobs submitted from the agent's workspace, and refuse a job
 * that is not waiting for approval with JOB_NOT_WAITING_APPROVAL. The
 * manifest has no tool that writes the policy or the budget.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { estimateOperation } from "../../execution/execute.js";
import { add, formatUsd, parseUsd, sub } from "../../policy/money.js";
import { writePolicy } from "../../policy/policy.js";
import { startRuntime, type RuntimeHandle } from "../../runtime/runtime.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../adapters/mcp.js";
import { manifest } from "./index.js";

let root: string;
let cwd: string;
let stateDir: string;
let net: FakeProviderNetwork;
let runtime: RuntimeHandle | undefined;
let estimate: string;
const savedEnv = { ...process.env };

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-policy-mcp-"));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The tools take no state directory: they use the configured one.
  Object.assign(process.env, { VIBEFRAME_RUNTIME_DIR: stateDir, XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
  net = createFakeProviderNetwork();
  net.install();
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  estimate = estimated.estimate.estimate.usd;
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  net.uninstall();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const dispatch = buildMcpDispatcher(manifest);
  const response = await dispatch(name, args);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

function setPolicy(doc: Record<string, unknown>): void {
  const written = writePolicy(stateDir, doc);
  if (!written.ok) throw new Error(written.failure.error);
}

interface Budget {
  limit: string | null;
  reserved: string;
  settled: string;
  remaining: string | null;
}

async function budget(): Promise<Budget> {
  const shown = await call("budget_show");
  expect(shown.success).toBe(true);
  return shown.budget as Budget;
}

async function tick(): Promise<void> {
  await runtime!.engine.tick();
  await runtime!.engine.idle();
}

describe("policy_show", () => {
  it("reports no policy, then the policy the CLI wrote, with its effective unknown-cost handling", async () => {
    const none = await call("policy_show");
    expect(none).toMatchObject({ success: true, stateDir, configured: false, policy: null, effective: null });

    setPolicy({ maxSpendUsd: "10.00", allowedProviders: ["mock", "grok"] });
    const shown = await call("policy_show");
    expect(shown).toMatchObject({
      success: true,
      stateDir,
      path: join(stateDir, "policy.json"),
      configured: true,
      policy: { maxSpendUsd: "10.00", allowedProviders: ["mock", "grok"] },
      effective: { unknownCost: "deny" },
    });
  });

  it("ignores a stateDir argument and reads the configured state directory", async () => {
    setPolicy({ localOnly: true });
    const elsewhere = join(root, "planted-state");
    const shown = await call("policy_show", { stateDir: elsewhere });
    expect(shown).toMatchObject({ success: true, stateDir, policy: { localOnly: true } });
  });
});

describe("budget_show", () => {
  it("shows limit, reserved, settled, and remaining as decimal strings that move as a job reserves and settles", async () => {
    setPolicy({ maxSpendUsd: "100.00" });
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });

    expect(await budget()).toEqual({ limit: "100.00", reserved: "0.00", settled: "0.00", remaining: "100.00" });

    const submitted = await call("job_submit", { operation: "video.generate", params: GROK });
    expect(submitted.success).toBe(true);
    const id = (submitted.job as { id: string }).id;
    expect(submitted.job).toMatchObject({ reservation: { usd: estimate, state: "reserved" }, estimate: { status: "estimated", usd: estimate } });

    const reserved = await budget();
    expect(reserved).toEqual({
      limit: "100.00",
      reserved: estimate,
      settled: "0.00",
      remaining: formatUsd(sub(parseUsd("100.00"), parseUsd(estimate))),
    });

    await runtime.engine.idle();
    await tick();
    expect(runtime.store.getJob(id)?.state).toBe("completed");
    expect(sim.counts.grok.submits).toBe(1);

    const settled = await budget();
    expect(settled.reserved).toBe("0.00");
    expect(parseUsd(settled.settled)).toBeGreaterThan(0n);
    expect(settled.remaining).toBe(formatUsd(sub(parseUsd("100.00"), parseUsd(settled.settled))));
    expect(formatUsd(add(parseUsd(settled.settled), parseUsd(settled.remaining!)))).toBe("100.00");
    const job = (await call("job_inspect", { id })).job as { reservation: { usd: string; state: string } };
    expect(["committed", "confirmed"]).toContain(job.reservation.state);
    // The reservation keeps the amount it held; settled spend is what the job was charged.
    expect(job.reservation.usd).toBe(estimate);
  });

  it("reports no limit when the policy sets none", async () => {
    expect(await budget()).toEqual({ limit: null, reserved: "0.00", settled: "0.00", remaining: null });
  });
});

describe("job_approve and job_reject", () => {
  beforeEach(async () => {
    // Any priced Grok request is over a threshold of one cent.
    setPolicy({ maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
    runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
  });

  it("do not reach a waiting job submitted from another workspace", async () => {
    simulateAsyncVideoProvider(net, { held: true });
    const other = join(root, "other-project");
    mkdirSync(other);
    const foreign = await runtime!.engine.submit({ operation: "video.generate", params: GROK, cwd: other, via: "cli" });
    if (!foreign.ok) throw new Error(foreign.failure.error);
    expect(foreign.job.state).toBe("waiting_approval");
    const id = foreign.job.id;

    expect(await call("job_approve", { id })).toMatchObject({ success: false, code: "JOB_NOT_FOUND" });
    expect(await call("job_reject", { id, reason: "not mine" })).toMatchObject({ success: false, code: "JOB_NOT_FOUND" });
    await tick();
    expect(runtime!.store.getJob(id)?.state).toBe("waiting_approval");
    expect(net.requests).toHaveLength(0);
  });

  it("approve a waiting job from this workspace, which then runs once", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const submitted = await call("job_submit", { operation: "video.generate", params: GROK });
    const id = (submitted.job as { id: string; state: string }).id;
    expect((submitted.job as { state: string }).state).toBe("waiting_approval");
    expect(submitted.job).toMatchObject({ policy: { outcome: "approval_required" } });
    expect(sim.counts.grok.submits).toBe(0);

    const approved = await call("job_approve", { id });
    expect(approved).toMatchObject({ success: true, costUsd: 0, job: { id, policy: { approvedBy: { via: "mcp" } } } });
    await runtime!.engine.idle();
    await tick();
    expect(runtime!.store.getJob(id)?.state).toBe("completed");
    expect(sim.counts.grok.submits).toBe(1);

    expect(await call("job_approve", { id })).toMatchObject({ success: false, code: "JOB_NOT_WAITING_APPROVAL" });
    expect(await call("job_reject", { id })).toMatchObject({ success: false, code: "JOB_NOT_WAITING_APPROVAL" });
  });

  it("reject a waiting job from this workspace: cancelled with the reason, nothing sent, reservation released", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const submitted = await call("job_submit", { operation: "video.generate", params: GROK });
    const id = (submitted.job as { id: string }).id;
    expect((await budget()).reserved).toBe(estimate);

    const rejected = await call("job_reject", { id, reason: "too expensive for a draft" });
    expect(rejected).toMatchObject({
      success: true,
      job: { id, state: "cancelled", error: { code: "JOB_REJECTED" }, reservation: { usd: estimate, state: "released" } },
    });
    expect(String((rejected.job as { error: { message: string } }).error.message)).toContain("too expensive for a draft");
    await tick();
    expect(sim.counts.grok.submits).toBe(0);
    expect(net.requests).toHaveLength(0);
    expect(await budget()).toMatchObject({ reserved: "0.00", settled: "0.00", remaining: "100.00" });
  });
});

describe("the manifest", () => {
  it("has no tool that writes the policy or the budget", () => {
    const names = manifest.map((tool) => tool.name);
    expect(names.filter((name) => /^(policy|budget)_(set|write|update|reset|clear|delete|loosen)/.test(name))).toEqual([]);
    expect(names.filter((name) => name.startsWith("policy_set") || name.startsWith("budget_set"))).toEqual([]);
    const tools = Object.fromEntries(manifest.map((tool) => [tool.name, tool]));
    for (const name of ["policy_show", "budget_show"]) {
      expect(tools[name].annotations, name).toEqual({ readOnly: true, openWorld: false });
      expect(tools[name].cost, name).toBe("free");
    }
  });

  it("marks job_approve with the same cost tier as job_submit, since approving runs the paid work", () => {
    const tools = Object.fromEntries(manifest.map((tool) => [tool.name, tool]));
    expect(tools.job_approve.cost).toBe(tools.job_submit.cost);
    expect(tools.job_reject.cost).toBe("free");
  });
});
