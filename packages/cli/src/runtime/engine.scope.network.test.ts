/**
 * The runtime serves jobs from many workspaces over a long life, so what a
 * job touches is decided by the job, at the moment it acts:
 *
 * - Every provider call for a job (submit, poll, download) uses the key the
 *   job's own workspace resolves to, not the one around the runtime's
 *   working directory.
 * - The output is checked again when the finished job is delivered: a
 *   directory swapped for a symlink to outside the workspace after submit
 *   receives nothing, and the verified artifact stays in the store.
 * - A take recorded at submit but not linked to its job when the runtime
 *   stopped is found again on recovery, linked, and settled once.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { artifactPath } from "../jobs/artifact-store.js";
import { openJobStore, type JobStore } from "../jobs/store.js";
import { findTake } from "../takes/query.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { OUTPUT_DELIVERY_FAILED, createJobEngine, type JobEngine } from "./engine.js";

let root: string;
let stateDir: string;
let project: string;
let outside: string;
let net: FakeProviderNetwork;
let store: JobStore;
let engine: JobEngine;
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-engine-scope-"));
  stateDir = join(root, "state");
  project = join(root, "film");
  outside = join(root, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(project, "STORYBOARD.md"), "# Film\n");
  process.env.RUNWAY_API_SECRET = "test-runway";
  delete process.env.VIBE_TAKES;
  net = createFakeProviderNetwork();
  net.install();
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });
});

afterEach(() => {
  engine.halt();
  store.close();
  net.uninstall();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

const VIDEO = { provider: "runway", prompt: "a paper boat drifts", duration: 5 };

async function run(): Promise<void> {
  await engine.idle();
  await engine.tick();
  await engine.idle();
}

describe("a job acts with its own workspace", () => {
  it("submits, polls and downloads with the key of the job's workspace", async () => {
    delete process.env.RUNWAY_API_SECRET;
    process.env.VIBE_NO_DOTENV = "";
    const runtimeHome = join(root, "runtime-home");
    mkdirSync(runtimeHome);
    writeFileSync(join(runtimeHome, ".env"), "RUNWAY_API_SECRET=key-of-the-runtime\n");
    writeFileSync(join(project, ".env"), "RUNWAY_API_SECRET=key-of-the-film\n");
    vi.spyOn(process, "cwd").mockReturnValue(runtimeHome);
    simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });

    const submitted = await engine.submit({ operation: "video.generate", params: { ...VIDEO, output: "clip.mp4" }, cwd: project, via: "cli" });
    if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
    await run();

    expect(store.getJob(submitted.job.id)!.state).toBe("completed");
    const keys = new Set(net.to("api.dev.runwayml.com").map((req) => req.headers.authorization ?? req.headers.Authorization));
    expect([...keys]).toEqual(["Bearer key-of-the-film"]);
    expect(process.env.RUNWAY_API_SECRET).toBeUndefined();
    expect(JSON.stringify(store.getJob(submitted.job.id))).not.toContain("key-of-the-film");
  });

  it("refuses a job from a workspace with no key, before any request", async () => {
    delete process.env.RUNWAY_API_SECRET;
    process.env.VIBE_NO_DOTENV = "";
    const runtimeHome = join(root, "runtime-home");
    mkdirSync(runtimeHome);
    writeFileSync(join(runtimeHome, ".env"), "RUNWAY_API_SECRET=key-of-the-runtime\n");
    vi.spyOn(process, "cwd").mockReturnValue(runtimeHome);
    simulateAsyncVideoProvider(net);

    const submitted = await engine.submit({ operation: "video.generate", params: VIDEO, cwd: project, via: "cli" });
    expect(submitted).toMatchObject({ ok: false, failure: { code: "API_KEY_MISSING" } });
    expect(net.to("api.dev.runwayml.com")).toEqual([]);
  });

  it("checks an agent's output again at delivery: a directory swapped for an outside symlink receives nothing", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true, pollsUntilDone: 0 });
    const submitted = await engine.submit({ operation: "video.generate", params: { ...VIDEO, output: "renders/clip.mp4" }, cwd: project, via: "mcp" });
    if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
    await engine.idle();
    expect(store.getJob(submitted.job.id)!.state).toBe("waiting_external");

    symlinkSync(outside, join(project, "renders"));
    sim.release();
    await run();

    const failed = store.getJob(submitted.job.id)!;
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe(OUTPUT_DELIVERY_FAILED);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(artifactPath(stateDir, sim.sha256))).toBe(true);
  });
});

describe("recovery links a take the job never recorded", () => {
  it("finds the submitted take by its provider job, links it, and settles it once when the job completes", async () => {
    const sim = simulateAsyncVideoProvider(net, { held: true, pollsUntilDone: 0 });
    const submitted = await engine.submit({ operation: "video.generate", params: { ...VIDEO, output: "clip.mp4" }, cwd: project, via: "cli" });
    if (!submitted.ok) throw new Error(submitted.failure.error);
    await engine.idle();
    const id = submitted.job.id;
    const takeId = store.getJob(id)!.takeId!;
    expect(takeId).toBeTruthy();

    // A stop between the move to waiting_external and the take link: the job never learned its take.
    engine.halt();
    store.patchJob(id, { takeId: null });
    engine = createJobEngine({ store, stateDir, concurrency: 4, pollIntervalMs: 1000 });

    const report = await engine.recover();
    expect(report.linkedTakes).toEqual([id]);
    expect(store.getJob(id)!.takeId).toBe(takeId);
    expect(store.events(id).filter((e) => e.type === "take_recorded").at(-1)?.data).toMatchObject({ takeId, recovered: true });

    sim.release();
    await run();
    expect(store.getJob(id)!.state).toBe("completed");
    expect((await findTake(takeId, { cwd: project }))!.take.status).toBe("completed");
    expect(store.events(id).filter((e) => e.type === "take_settled")).toHaveLength(1);

    // A second recovery finds nothing left to link.
    expect((await engine.recover()).linkedTakes).toEqual([]);
  });
});
