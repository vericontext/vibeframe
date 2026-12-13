/**
 * The mock video provider in a durable job without an output: a remote
 * application (an HTTP caller that collects results by download) names no
 * file on the runtime's host, as it may for a remote provider. The job keeps
 * the video only in the artifact store and writes nothing into its
 * workspace. Outside a job there is no artifact store, so `operation
 * execute` still needs an output and says where to send the request instead.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { executeOperation } from "../execution/execute.js";
import { artifactPath } from "../jobs/artifact-store.js";
import { openJobStore, type JobStore } from "../jobs/store.js";
import { FAKE_PNG } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";

let root: string;
let cwd: string;
let stateDir: string;
let store: JobStore;
let engine: JobEngine;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-mock-video-"));
  cwd = join(root, "work");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "frame.png"), FAKE_PNG);
  stateDir = join(root, "state");
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 1, pollIntervalMs: 1000 });
});

afterEach(() => {
  engine.halt();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

const params = { provider: "mock", prompt: "a still frame", image: "frame.png", duration: 1 };

describe.skipIf(!ffmpegToolsAvailable())("the mock video provider without an output", () => {
  it("in a job, keeps the video only in the artifact store and writes nothing into the workspace", async () => {
    const submitted = await engine.submit({ operation: "video.generate", params, cwd, via: "http" });
    if (!submitted.ok) throw new Error(`submit refused: ${submitted.failure.code}: ${submitted.failure.error}`);
    await engine.tick();
    await engine.idle();

    const job = store.getJob(submitted.job.id)!;
    expect(job.state).toBe("completed");
    expect(job.receipt?.status).toBe("completed");
    const [output] = job.receipt!.outputs;
    expect(output.mimeType).toBe("video/mp4");
    expect(output.path).toBe(artifactPath(stateDir, output.hash.value));
    expect(existsSync(output.path)).toBe(true);
    expect(readdirSync(cwd)).toEqual(["frame.png"]);
    // Nothing is left in the store's staging directory.
    const staging = join(stateDir, "artifacts", "tmp");
    expect(existsSync(staging) ? readdirSync(staging) : []).toEqual([]);
  });

  it("outside a job, still needs an output and names vibe job submit", async () => {
    const result = await executeOperation({ operation: "video.generate", params }, { cwd, via: "cli", stateDir });
    if (result.ok) throw new Error("expected a refusal");
    expect(result.failure.code).toBe("USAGE_ERROR");
    expect(`${result.failure.error} ${result.failure.suggestion ?? ""}`).toContain("vibe job submit");
    expect(readdirSync(cwd)).toEqual(["frame.png"]);
  });
});
