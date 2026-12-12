/**
 * video.generate as a durable job, end to end on the fake provider network
 * through the real provider class (only `fetch` is faked): queued,
 * submitting, waiting_external, collecting, completed; exactly one submit;
 * the verified artifact in the store; a schema-valid receipt; and one take,
 * recorded as submitted and settled once as completed. An idempotency key
 * returns the same job without a second submit, and a different request
 * under the same key is refused.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { artifactPath } from "../jobs/artifact-store.js";
import { openJobStore, type JobStore } from "../jobs/store.js";
import { executeTakeList, findTake } from "../takes/query.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let root: string;
let stateDir: string;
let project: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-engine-net-"));
  stateDir = join(root, "state");
  project = join(root, "film");
  mkdirSync(project);
  writeFileSync(join(project, "STORYBOARD.md"), "# Film\n");
  process.env.RUNWAY_API_SECRET = "test-runway";
  delete process.env.VIBE_TAKES;
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
});

afterEach(async () => {
  engine.halt();
  store.close();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

const VIDEO = { provider: "runway", prompt: "a paper boat drifts", duration: 5 };

describe("video.generate as a durable job", () => {
  it("runs submit, wait, poll, verified collect, receipt, and settles its one take", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 1 });
    const submitted = await engine.submit({ operation: "video.generate", params: { ...VIDEO, output: "clip.mp4" }, cwd: project, via: "cli" });
    if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
    const id = submitted.job.id;
    await engine.idle();

    const waiting = store.getJob(id)!;
    expect(waiting.state).toBe("waiting_external");
    expect(waiting.external?.id).toMatch(/^sim-runway-/);
    expect(waiting.external?.handle?.provider).toBe("runway");
    expect(waiting.takeId).toBeDefined();
    const takeId = waiting.takeId!;
    expect((await findTake(takeId, { cwd: project }))?.take.status).toBe("submitted");

    // First poll: still running. Second poll: done, collected, completed.
    await engine.tick();
    await engine.idle();
    expect(store.getJob(id)!.state).toBe("waiting_external");
    await engine.tick();
    await engine.idle();

    const done = store.getJob(id)!;
    expect(done.state).toBe("completed");
    expect(done.history.map((h) => h.to)).toEqual(["queued", "submitting", "waiting_external", "collecting", "completed"]);
    expect(sim.counts.runway).toEqual({ submits: 1, polls: 2, cancels: 0, downloads: 1 });

    const [artifact] = done.artifacts;
    expect(artifact.hash.value).toBe(sim.sha256);
    expect(artifact.hash.value).toBe(createHash("sha256").update(sim.video).digest("hex"));
    expect(artifact.bytes).toBe(sim.video.length);
    expect(artifact.path).toBe(join(project, "clip.mp4"));
    expect(artifact.storePath).toBe(artifactPath(stateDir, sim.sha256));
    expect(readFileSync(artifactPath(stateDir, sim.sha256))).toEqual(sim.video);
    expect(readFileSync(join(project, "clip.mp4"))).toEqual(sim.video);

    const receipt = done.receipt!;
    expect(validateReceipt(receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);
    expect(receipt).toMatchObject({ operation: "video.generate", status: "completed", provider: "runway", jobId: id, takeId });
    expect(receipt.outputs[0].hash.value).toBe(sim.sha256);
    expect(receipt.cost).toMatchObject({ basis: "reported", verified: true });
    expect(done.usage).toBeDefined();

    const settled = (await findTake(takeId, { cwd: project }))!.take;
    expect(settled.status).toBe("completed");
    expect(settled.settledAt).toBeDefined();
    const takes = await executeTakeList({ cwd: project });
    expect(takes.takes.map((t) => t.id)).toEqual([takeId]);
    expect(store.events(id).filter((e) => e.type === "take_settled")).toHaveLength(1);

    // More ticks change nothing: no second submit, poll, or settle.
    await engine.tick();
    await engine.idle();
    expect(sim.counts.runway.submits).toBe(1);
    expect(store.getJob(id)!.state).toBe("completed");
  });

  it("keeps the artifact in the store when no output was asked for", async () => {
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const submitted = await engine.submit({ operation: "video.generate", params: VIDEO, cwd: project, via: "cli" });
    if (!submitted.ok) throw new Error(submitted.failure.error);
    await engine.idle();
    await engine.tick();
    await engine.idle();
    const done = store.getJob(submitted.job.id)!;
    expect(done.state).toBe("completed");
    expect(done.artifacts[0].path).toBe(artifactPath(stateDir, sim.sha256));
    expect(existsSync(join(project, "clip.mp4"))).toBe(false);
  });
});

describe("idempotency", () => {
  it("returns the same job for the same key and request, with one provider submit", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true });
    const request = { operation: "video.generate", params: VIDEO, cwd: project, via: "cli" as const, idempotencyKey: "boat-1" };
    const first = await engine.submit(request);
    const second = await engine.submit({ ...request, params: { duration: 5, prompt: VIDEO.prompt, provider: "runway" } });
    await engine.idle();
    const third = await engine.submit(request);
    if (!first.ok || !second.ok || !third.ok) throw new Error("submit refused");
    expect(first.replay).toBe(false);
    expect(second.replay).toBe(true);
    expect(third.replay).toBe(true);
    expect(second.job.id).toBe(first.job.id);
    expect(third.job.id).toBe(first.job.id);
    expect(store.listJobs()).toHaveLength(1);
    expect(sim.counts.runway.submits).toBe(1);
  });

  it("refuses the same key with a different request", async () => {
    simulateAsyncVideoProvider(net, { held: true });
    const first = await engine.submit({ operation: "video.generate", params: VIDEO, cwd: project, via: "cli", idempotencyKey: "boat-2" });
    expect(first.ok).toBe(true);
    const conflict = await engine.submit({
      operation: "video.generate",
      params: { ...VIDEO, prompt: "a different boat" },
      cwd: project,
      via: "cli",
      idempotencyKey: "boat-2",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.failure.code).toBe("IDEMPOTENCY_CONFLICT");
      expect(conflict.failure.data?.jobId).toBe(first.ok ? first.job.id : undefined);
    }
    await engine.idle();
    expect(store.listJobs()).toHaveLength(1);
  });
});
