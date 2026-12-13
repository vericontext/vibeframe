/**
 * Cancel on the fake provider network, through the runtime and the
 * executors the CLI and MCP tools call. A provider that cancels moves the
 * job to cancel_requested and, once a poll confirms it, to cancelled. A
 * provider with no cancel API (Grok) or one that refuses (Runway answering
 * 400) leaves the job truthfully waiting, with the cancel error on the job
 * and a cancel_failed event. A terminal job refuses the cancel.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork, type SimulatedVideoProvider } from "../testing/fake-provider-network.js";
import { executeJobCancel, executeJobEvents, executeJobInspect } from "./executors.js";
import { startRuntime, type RuntimeHandle } from "./runtime.js";

let root: string;
let stateDir: string;
let cwd: string;
let net: FakeProviderNetwork;
let runtime: RuntimeHandle;
const savedEnv = { ...process.env };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-cancel-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
  Object.assign(process.env, { RUNWAY_API_SECRET: "test-runway", XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
  net = createFakeProviderNetwork();
  net.install();
  runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
});

afterEach(async () => {
  runtime.abandon();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

async function waitingJob(provider: SimulatedVideoProvider): Promise<string> {
  const result = await runtime.engine.submit({ operation: "video.generate", params: { provider, prompt: "a paper boat drifts", duration: 5 }, cwd, via: "cli" });
  if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  await runtime.engine.idle();
  expect(runtime.store.getJob(result.job.id)?.state).toBe("waiting_external");
  return result.job.id;
}

async function tick(): Promise<void> {
  await runtime.engine.tick();
  await runtime.engine.idle();
}

describe("cancel", () => {
  it("a cancelling provider: cancel_requested, then cancelled once a poll confirms it", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true, cancel: "ok" });
    const id = await waitingJob("runway");

    const cancelled = await executeJobCancel({ stateDir, id });
    if (!cancelled.success) throw new Error(cancelled.error);
    expect(cancelled.job.state).toBe("cancel_requested");
    expect(sim.counts.runway.cancels).toBe(1);

    await tick();
    const job = runtime.store.getJob(id)!;
    expect(job.state).toBe("cancelled");
    expect(job.history.map((h) => h.to)).toEqual(["queued", "submitting", "waiting_external", "cancel_requested", "cancelled"]);
    expect(job.cancelError).toBeNull();
  });

  it.each([
    ["grok", undefined, "CANCEL_NOT_SUPPORTED"],
    ["runway", "refuse", "CANCEL_REFUSED"],
  ] as const)("%s (%s): the job is not cancelled and carries the cancel error", async (provider, cancel, code) => {
    const sim = simulateAsyncVideoProvider(net, { held: true, ...(cancel ? { cancel } : {}) });
    const id = await waitingJob(provider);

    const result = await executeJobCancel({ stateDir, id });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.failure.code).toBe("CANCEL_NOT_CONFIRMED");
      expect(result.failure.exitCode).not.toBe(0);
    }

    const inspected = await executeJobInspect({ stateDir, id });
    if (!inspected.success) throw new Error(inspected.error);
    expect(inspected.job.state).toBe("waiting_external");
    expect(inspected.job.cancelError?.code).toBe(code);
    expect(inspected.runtimeRunning).toBe(true);

    const events = await executeJobEvents({ stateDir, id });
    if (!events.success) throw new Error(events.error);
    const failed = events.events.filter((e) => e.type === "cancel_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0].data?.code).toBe(code);

    // The job still finishes truthfully when the provider does.
    sim.release();
    await tick();
    await tick();
    expect(runtime.store.getJob(id)?.state).toBe("completed");
  });

  it("refuses to cancel a terminal job", async () => {
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const id = await waitingJob("runway");
    await tick();
    expect(runtime.store.getJob(id)?.state).toBe("completed");

    const result = await executeJobCancel({ stateDir, id });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.failure.code).toBe("JOB_ALREADY_TERMINAL");
    expect(runtime.store.getJob(id)?.state).toBe("completed");
  });
});
