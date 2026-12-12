/**
 * Approval, on the fake provider network through the runtime and the
 * executors behind `vibe job approve|reject` and MCP `job_reject` (only the CLI approves).
 * A request over the policy's approval threshold waits in waiting_approval
 * with its reservation held and nothing sent. Approving it dispatches it
 * once and it completes; rejecting it ends it cancelled with a structured
 * reason, sends nothing, releases the reservation and leaves settled spend
 * unchanged. A job that is not waiting for approval is refused with
 * JOB_NOT_WAITING_APPROVAL, and an MCP caller cannot reach a job outside
 * its workspace.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { executeBudgetShow, executeJobApprove, executeJobEvents, executeJobList, executeJobReject } from "./executors.js";
import { startRuntime, type RuntimeHandle } from "./runtime.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let root: string;
let stateDir: string;
let cwd: string;
let net: FakeProviderNetwork;
let runtime: RuntimeHandle;
let estimate: string;
const savedEnv = { ...process.env };

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-approval-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
  Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
  net = createFakeProviderNetwork();
  net.install();
  const estimated = await estimateOperation({ operation: "video.generate", params: GROK }, { cwd, via: "cli", stateDir });
  if (!estimated.ok || estimated.estimate.estimate.usd === undefined) throw new Error("Grok has no catalog price");
  estimate = estimated.estimate.estimate.usd;
  // Any priced Grok request is over a threshold of one cent.
  const written = writePolicy(stateDir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
  if (!written.ok) throw new Error(written.failure.error);
  runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
});

afterEach(() => {
  runtime.abandon();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

async function tick(): Promise<void> {
  await runtime.engine.tick();
  await runtime.engine.idle();
}

async function waitingJob(): Promise<string> {
  const submitted = await runtime.engine.submit({ operation: "video.generate", params: GROK, cwd, via: "cli" });
  if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
  expect(submitted.job.state).toBe("waiting_approval");
  await tick();
  return submitted.job.id;
}

async function budget() {
  const shown = await executeBudgetShow({ stateDir });
  if (!shown.success) throw new Error(shown.error);
  return shown.budget;
}

describe("AC-4: approval", () => {
  it("holds an over-threshold job in waiting_approval with its reservation and nothing sent, then approve dispatches it once and it completes", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await waitingJob();

    const waiting = runtime.store.getJob(id)!;
    expect(waiting.state).toBe("waiting_approval");
    expect(waiting.policy).toMatchObject({ outcome: "approval_required" });
    expect(waiting.policy?.rules).toContain("approval_threshold");
    expect(waiting.reservation).toEqual({ usd: estimate, state: "reserved" });
    expect(sim.counts.grok).toEqual({ submits: 0, polls: 0, cancels: 0, downloads: 0 });
    expect(net.requests).toHaveLength(0);
    expect(await budget()).toMatchObject({ reserved: estimate, settled: "0.00" });
    const listed = await executeJobList({ stateDir, state: "waiting_approval" });
    if (!listed.success) throw new Error(listed.error);
    expect(listed.jobs.map((job) => job.id)).toEqual([id]);

    const approved = await executeJobApprove({ stateDir, id, via: "cli" });
    if (!approved.success) throw new Error(approved.error);
    expect(approved.job.policy?.approvedBy?.via).toBe("cli");
    await runtime.engine.idle();
    expect(sim.counts.grok.submits).toBe(1);
    await tick();

    const done = runtime.store.getJob(id)!;
    expect(done.state).toBe("completed");
    expect(done.history.map((h) => h.to)).toEqual(["waiting_approval", "queued", "submitting", "waiting_external", "collecting", "completed"]);
    expect(done.history[1].reason).toBe("approved");
    expect(sim.counts.grok.submits).toBe(1);
    expect(done.receipt?.accounting?.policy).toMatchObject({ outcome: "approval_required", approvedBy: { via: "cli" } });
    expect(validateReceipt(done.receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);

    const events = await executeJobEvents({ stateDir, id });
    if (!events.success) throw new Error(events.error);
    const types = events.events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["policy_decided", "reserved", "approved", "settled"]));
    expect(types.indexOf("reserved")).toBeLessThan(types.indexOf("approved"));
  });

  it("reject ends the job cancelled with a structured reason, sends nothing, releases the reservation and leaves settled spend unchanged", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await waitingJob();
    const before = await budget();
    expect(before.reserved).toBe(estimate);

    const rejected = await executeJobReject({ stateDir, id, via: "mcp", reason: "too expensive for a draft", workspace: cwd });
    if (!rejected.success) throw new Error(rejected.error);
    expect(rejected.job.state).toBe("cancelled");
    expect(rejected.job.error).toMatchObject({ code: "JOB_REJECTED" });
    expect(rejected.job.error?.message).toContain("too expensive for a draft");
    expect(rejected.job.reservation).toEqual({ usd: estimate, state: "released" });

    await tick();
    expect(sim.counts.grok.submits).toBe(0);
    expect(net.requests).toHaveLength(0);
    expect(await budget()).toMatchObject({ reserved: "0.00", settled: before.settled });

    const events = await executeJobEvents({ stateDir, id });
    if (!events.success) throw new Error(events.error);
    expect(events.events.map((e) => e.type)).toEqual(expect.arrayContaining(["rejected", "released"]));
  });

  it("refuses approve and reject of a job that is not waiting for approval with JOB_NOT_WAITING_APPROVAL", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await waitingJob();
    const approved = await executeJobApprove({ stateDir, id, via: "cli" });
    expect(approved.success).toBe(true);
    await runtime.engine.idle();
    await tick();
    expect(runtime.store.getJob(id)?.state).toBe("completed");

    const again = await executeJobApprove({ stateDir, id, via: "cli" });
    expect(again.success ? "approved" : again.failure.code).toBe("JOB_NOT_WAITING_APPROVAL");
    if (!again.success) expect(again.failure.data).toMatchObject({ jobId: id, state: "completed" });
    const late = await executeJobReject({ stateDir, id, via: "cli" });
    expect(late.success ? "rejected" : late.failure.code).toBe("JOB_NOT_WAITING_APPROVAL");

    const missing = await executeJobApprove({ stateDir, id: "job_missing", via: "cli" });
    expect(missing.success ? "approved" : missing.failure.code).toBe("JOB_NOT_FOUND");
  });

  it("refuses an approval from an agent (via mcp) with APPROVAL_NOT_ALLOWED, leaving the job waiting with nothing sent", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await waitingJob();
    const fromAgent = await executeJobApprove({ stateDir, id, via: "mcp" });
    expect(fromAgent.success ? "approved" : fromAgent.failure.code).toBe("APPROVAL_NOT_ALLOWED");
    if (!fromAgent.success) expect(fromAgent.failure.suggestion).toContain(`vibe job approve ${id}`);
    await tick();
    expect(runtime.store.getJob(id)?.state).toBe("waiting_approval");
    expect(net.requests).toHaveLength(0);
    // An agent may still reject: that only tightens.
    const rejected = await executeJobReject({ stateDir, id, via: "mcp" });
    expect(rejected.success).toBe(true);
  });

  it("keeps an MCP caller to its own workspace", async () => {
    simulateAsyncVideoProvider(net, { held: true });
    const id = await waitingJob();
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const approved = await executeJobApprove({ stateDir, id, via: "mcp", workspace: elsewhere });
    expect(approved.success ? "approved" : approved.failure.code).toBe("JOB_NOT_FOUND");
    const rejected = await executeJobReject({ stateDir, id, via: "mcp", workspace: elsewhere });
    expect(rejected.success ? "rejected" : rejected.failure.code).toBe("JOB_NOT_FOUND");
    expect(runtime.store.getJob(id)?.state).toBe("waiting_approval");
  });

  it("withdraws a waiting job on cancel and releases its reservation", async () => {
    simulateAsyncVideoProvider(net, { held: true });
    const id = await waitingJob();
    const cancelled = await runtime.engine.cancel(id);
    if (!cancelled.ok) throw new Error(cancelled.failure.error);
    expect(cancelled.job.state).toBe("cancelled");
    expect(cancelled.job.reservation?.state).toBe("released");
    expect(await budget()).toMatchObject({ reserved: "0.00", settled: "0.00" });
    expect(net.requests).toHaveLength(0);
  });
});
