/**
 * Recovery on the fake provider network, in process: a runtime is
 * abandoned (no graceful shutdown, the lock left behind, as a crash leaves
 * it) and a new one starts on the same state directory.
 *
 * - A job waiting on the provider is still there and completes by polling
 *   with its stored handle; the provider saw one submit.
 * - A crash between the provider's acceptance and the persisted handle
 *   leaves an unknown submit: unknown_external_state, never queued again.
 * - A submit that times out after the provider took it is
 *   unknown_external_state with the may-have-billed error; neither more
 *   ticks nor a restart send a second submit, and retry needs the explicit
 *   acknowledgement.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { EXTERNAL_STATE_UNKNOWN } from "./engine.js";
import { executeJobList, executeJobRetry } from "./executors.js";
import { startRuntime, type RuntimeHandle, type StartRuntimeOptions } from "./runtime.js";

let root: string;
let stateDir: string;
let cwd: string;
let net: FakeProviderNetwork;
const live: RuntimeHandle[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-recovery-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
  process.env.RUNWAY_API_SECRET = "test-runway";
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(async () => {
  for (const runtime of live.splice(0)) runtime.abandon();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

/** A runtime whose own loop never fires during a test: the test ticks it. */
async function start(options: Omit<StartRuntimeOptions, "stateDir"> = {}): Promise<RuntimeHandle> {
  const runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000, ...options });
  live.push(runtime);
  return runtime;
}

function crash(runtime: RuntimeHandle): void {
  runtime.abandon();
  live.splice(live.indexOf(runtime), 1);
}

async function settle(runtime: RuntimeHandle, rounds = 1): Promise<void> {
  await runtime.engine.idle();
  for (let i = 0; i < rounds; i++) {
    await runtime.engine.tick();
    await runtime.engine.idle();
  }
}

const VIDEO = { provider: "runway", prompt: "a paper boat drifts", duration: 5 };

async function submitVideo(runtime: RuntimeHandle, output?: string): Promise<string> {
  const result = await runtime.engine.submit({ operation: "video.generate", params: { ...VIDEO, ...(output ? { output } : {}) }, cwd, via: "cli" });
  if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
  return result.job.id;
}

describe("a crash while jobs wait on the provider", () => {
  it("keeps every job and completes the waiting ones by polling, never resubmitting", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true });
    const first = await start({ concurrency: 4 });
    const waiting = [await submitVideo(first, "a.mp4"), await submitVideo(first, "b.mp4")];
    const local = await first.engine.submit({
      operation: "image.generate",
      params: { provider: "mock", prompt: "card", width: 32, height: 18, output: "card.png" },
      cwd,
      via: "cli",
    });
    if (!local.ok) throw new Error(local.failure.error);
    await settle(first);
    expect(waiting.map((id) => first.store.getJob(id)?.state)).toEqual(["waiting_external", "waiting_external"]);
    expect(first.store.getJob(local.job.id)?.state).toBe("completed");
    const pollsBefore = sim.counts.runway.polls;
    crash(first);

    const second = await start();
    const listed = await executeJobList({ stateDir });
    if (!listed.success) throw new Error(listed.error);
    expect(listed.jobs.map((j) => j.id).sort()).toEqual([...waiting, local.job.id].sort());
    expect(second.recovery.resumed.sort()).toEqual([...waiting].sort());

    sim.release();
    await settle(second, 2);
    for (const id of waiting) {
      const job = second.store.getJob(id)!;
      expect(job.state).toBe("completed");
      expect(job.history.filter((h) => h.to === "submitting")).toHaveLength(1);
      expect(second.store.events(id).some((e) => e.type === "recovered")).toBe(true);
    }
    expect(sim.counts.runway.submits).toBe(2);
    expect(sim.counts.runway.polls - pollsBefore).toBeGreaterThanOrEqual(2);
    await second.stop();
    live.splice(live.indexOf(second), 1);
  });

  it("leaves a submit the provider accepted before its handle was stored in unknown_external_state", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true });
    let accepted!: () => void;
    const acceptedSeen = new Promise<void>((done) => {
      accepted = done;
    });
    const first = await start({
      hooks: {
        // The process dies here: the provider has the job, the store does not have its id.
        onAccepted: () => {
          accepted();
          return new Promise<void>(() => undefined);
        },
      },
    });
    const id = await submitVideo(first);
    await acceptedSeen;
    expect(first.store.getJob(id)?.state).toBe("submitting");
    crash(first);

    const second = await start();
    const job = second.store.getJob(id)!;
    expect(job.state).toBe("unknown_external_state");
    expect(job.error?.code).toBe(EXTERNAL_STATE_UNKNOWN);
    expect(job.error?.message).toMatch(/may have accepted/);
    expect(job.history.map((h) => h.to)).toEqual(["queued", "submitting", "unknown_external_state"]);

    await settle(second, 3);
    expect(second.store.getJob(id)?.state).toBe("unknown_external_state");
    expect(sim.counts.runway.submits).toBe(1);
  });
});

describe("a submit that times out after the provider took it", () => {
  it("is unknown_external_state, never resubmitted on its own, and retried only with acknowledgement", async () => {
    const sim = simulateAsyncVideoProvider(net, { submit: "timeout-after-accept" });
    const first = await start();
    const id = await submitVideo(first);
    await settle(first);

    const unknown = first.store.getJob(id)!;
    expect(unknown.state).toBe("unknown_external_state");
    expect(unknown.error).toMatchObject({ code: EXTERNAL_STATE_UNKNOWN, kind: "unconfirmed" });
    expect(unknown.error?.message).toMatch(/may have accepted this request and may bill it/);
    expect(unknown.cost).toMatchObject({ basis: "estimate", verified: false });
    expect(sim.counts.runway.submits).toBe(1);

    await settle(first, 3);
    expect(sim.counts.runway.submits).toBe(1);

    await first.stop();
    live.splice(live.indexOf(first), 1);
    const second = await start();
    await settle(second, 3);
    expect(second.store.getJob(id)?.state).toBe("unknown_external_state");
    expect(sim.counts.runway.submits).toBe(1);

    const refused = await executeJobRetry({ stateDir, id });
    expect(refused.success).toBe(false);
    if (!refused.success) {
      expect(refused.failure.code).toBe("RETRY_NEEDS_ACKNOWLEDGEMENT");
      expect(refused.failure.error).toMatch(/billed/);
    }
    expect(second.store.getJob(id)?.state).toBe("unknown_external_state");
    expect(sim.counts.runway.submits).toBe(1);

    const accepted = await executeJobRetry({ stateDir, id, acknowledgeUnknown: true });
    expect(accepted.success).toBe(true);
    await settle(second);
    const retried = second.store.getJob(id)!;
    expect(retried.attempts).toBe(2);
    expect(retried.history.some((h) => h.to === "queued" && h.reason === "acknowledged_retry")).toBe(true);
    expect(sim.counts.runway.submits).toBe(2);
  });
});
