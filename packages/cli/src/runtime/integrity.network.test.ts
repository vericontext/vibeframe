/**
 * Artifact integrity on the fake provider network. A truncated download
 * (fewer bytes than Content-Length) and a corrupted one (bytes that do not
 * match the declared digest) both fail the job with ARTIFACT_INTEGRITY_FAILED:
 * nothing is stored under artifacts/sha256, no output is written, and the
 * provider sees one submit. `job retry` collects again from the same
 * external id, without a second submit.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ARTIFACT_INTEGRITY_FAILED, artifactPath } from "../jobs/artifact-store.js";
import { artifactShaDir } from "../jobs/paths.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { executeJobRetry } from "./executors.js";
import { startRuntime, type RuntimeHandle } from "./runtime.js";

let root: string;
let stateDir: string;
let cwd: string;
let net: FakeProviderNetwork;
let runtime: RuntimeHandle;
const savedEnv = { ...process.env };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "vibe-integrity-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
  Object.assign(process.env, { RUNWAY_API_SECRET: "test-runway", VIBE_TAKES: "off" });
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

/** Every file under artifacts/sha256. */
function storedFiles(): string[] {
  const dir = artifactShaDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((prefix) => readdirSync(join(dir, prefix)));
}

async function round(): Promise<void> {
  await runtime.engine.tick();
  await runtime.engine.idle();
}

describe("artifact integrity", () => {
  it.each(["truncated", "corrupt-digest"] as const)("a %s download fails the job, stores nothing, and retry re-collects without a submit", async (download) => {
    const bad = simulateAsyncVideoProvider(net, { pollsUntilDone: 0, download });
    const submitted = await runtime.engine.submit({
      operation: "video.generate",
      params: { provider: "runway", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" },
      cwd,
      via: "cli",
    });
    if (!submitted.ok) throw new Error(submitted.failure.error);
    const id = submitted.job.id;
    await runtime.engine.idle();
    await round();

    const failed = runtime.store.getJob(id)!;
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe(ARTIFACT_INTEGRITY_FAILED);
    expect(failed.error?.message).toMatch(download === "truncated" ? /size mismatch/ : /digest mismatch/);
    expect(failed.external?.id).toMatch(/^sim-runway-/);
    expect(failed.artifacts).toEqual([]);
    expect(storedFiles()).toEqual([]);
    expect(existsSync(join(cwd, "clip.mp4"))).toBe(false);
    expect(bad.counts.runway.submits).toBe(1);
    expect(bad.counts.runway.downloads).toBe(1);

    // More ticks do not touch a failed job.
    await round();
    expect(bad.counts.runway).toMatchObject({ submits: 1, downloads: 1 });

    // The provider serves the whole file now; retry collects it from the same external id.
    const good = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const retried = await executeJobRetry({ stateDir, id });
    if (!retried.success) throw new Error(retried.error);
    expect(retried.job.state).toBe("waiting_external");
    expect(retried.job.external?.id).toBe(failed.external?.id);
    await round();

    const done = runtime.store.getJob(id)!;
    expect(done.state).toBe("completed");
    expect(done.attempts).toBe(2);
    expect(done.history.map((h) => h.to)).toEqual(["queued", "submitting", "waiting_external", "collecting", "failed", "waiting_external", "collecting", "completed"]);
    expect(bad.counts.runway.submits + good.counts.runway.submits).toBe(1);
    expect(good.counts.runway.downloads).toBe(1);
    expect(done.artifacts[0].hash.value).toBe(good.sha256);
    expect(storedFiles()).toEqual([good.sha256]);
    expect(readFileSync(artifactPath(stateDir, good.sha256))).toEqual(good.video);
    expect(readFileSync(join(cwd, "clip.mp4"))).toEqual(good.video);
  });
});
