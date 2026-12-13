/**
 * Bounded local concurrency with backpressure (AC-7), with real FFmpeg.
 *
 * One engine with room for four jobs and a local limit of two takes six
 * media.transcode jobs, then one image.generate job on a cloud provider
 * (the fake provider network, a placeholder key). Every local job is held
 * as it starts (the engine's `beforeRun` hook) and released one at a time,
 * and the job store is observed at every start and every release: never
 * more than two local jobs are active, the others wait queued, the cloud
 * job submitted after them is not held back by the local limit, and every
 * job completes.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { ACTIVE_STATES } from "../jobs/states.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { until } from "../testing/workflow-harness.js";
import { createJobEngine, type JobEngine } from "./engine.js";

const LOCAL_LIMIT = 2;
const LOCAL_JOBS = 6;

let root: string;
let project: string;
let stateDir: string;
let store: JobStore;
let engine: JobEngine;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(() => {
  if (!ffmpegToolsAvailable()) return;
  root = mkdtempSync(join(tmpdir(), "vibe-local-concurrency-"));
  project = join(root, "film");
  stateDir = join(root, "state");
  mkdirSync(project);
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=12:d=0.5", "-c:v", "mpeg4", join(project, "clip.mov")]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
});

afterEach(() => {
  if (!root) return;
  engine?.halt();
  store.close();
  net.uninstall();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

interface Observation {
  runningLocal: number;
  queuedLocal: number;
}

describe.skipIf(!ffmpegToolsAvailable())("local concurrency", () => {
  it("never runs more local jobs than the local limit, queues the rest, does not hold back a cloud job, and completes them all", async () => {
    const observations: Observation[] = [];
    const held: Array<() => void> = [];
    const isLocal = (job: Job) => job.operation === "media.transcode";
    const observe = () => {
      const jobs = store.listJobs().filter(isLocal);
      observations.push({
        runningLocal: jobs.filter((job) => ACTIVE_STATES.includes(job.state)).length,
        queuedLocal: jobs.filter((job) => job.state === "queued").length,
      });
    };
    engine = createJobEngine({
      store,
      stateDir,
      concurrency: 4,
      localConcurrency: LOCAL_LIMIT,
      pollIntervalMs: 1000,
      hooks: {
        beforeRun: (job) => {
          if (!isLocal(job)) return;
          observe();
          return new Promise<void>((release) => held.push(release));
        },
      },
    });
    expect(engine.localConcurrency).toBe(LOCAL_LIMIT);

    const localIds: string[] = [];
    for (let i = 0; i < LOCAL_JOBS; i += 1) {
      const submitted = await engine.submit({ operation: "media.transcode", params: { input: "clip.mov", output: `out/clip-${i}.mp4` }, cwd: project, via: "cli" });
      if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
      expect(submitted.job.routing?.winner?.location).toBe("local");
      localIds.push(submitted.job.id);
      observe();
    }
    await until(() => held.length === LOCAL_LIMIT || undefined, "the first local jobs to start");
    observe();
    expect(observations.at(-1)).toEqual({ runningLocal: LOCAL_LIMIT, queuedLocal: LOCAL_JOBS - LOCAL_LIMIT });

    // Submitted after the queued local jobs, the cloud job takes a free slot at once.
    const cloud = await engine.submit({ operation: "image.generate", params: { provider: "openai", prompt: "a title card", output: "cloud.png" }, cwd: project, via: "cli" });
    if (!cloud.ok) throw new Error(`${cloud.failure.code}: ${cloud.failure.error}`);
    expect(cloud.job.routing?.winner?.location).toBe("remote");
    await until(() => store.getJob(cloud.job.id)?.state === "completed" || undefined, "the cloud job to complete");
    observe();
    expect(observations.at(-1)).toEqual({ runningLocal: LOCAL_LIMIT, queuedLocal: LOCAL_JOBS - LOCAL_LIMIT });
    expect(net.to("api.openai.com")).toHaveLength(1);

    // Release the local jobs one at a time; each release lets exactly one queued job start.
    let released = 0;
    while (released < LOCAL_JOBS) {
      await until(() => held.length > 0 || undefined, "a local job to start");
      held.shift()!();
      released += 1;
      observe();
    }
    await engine.idle();

    for (const id of localIds) expect(store.getJob(id)?.state).toBe("completed");
    expect(Math.max(...observations.map((o) => o.runningLocal))).toBeLessThanOrEqual(LOCAL_LIMIT);
    expect(Math.max(...observations.map((o) => o.queuedLocal))).toBeGreaterThan(0);
    // Every local job was seen starting (its beforeRun observation), and the last ones with none left queued.
    expect(observations.filter((o) => o.queuedLocal === 0).length).toBeGreaterThan(0);
  });
});
