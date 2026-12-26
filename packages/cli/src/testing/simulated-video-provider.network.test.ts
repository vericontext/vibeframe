/**
 * The simulated asynchronous video provider, through the real provider
 * classes (createVideoGenerator): each control does what durable job tests
 * rely on. Jobs complete after the set number of polls, or stay running
 * until released in process or by a gate file; a submit can be taken and
 * then time out or drop; Runway's cancel can succeed or be refused while
 * Grok has none; a download can be whole, truncated, or carry a wrong
 * digest; and every request lands in the log file as it happens.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProviderError, createVideoGenerator, withSingleAttempt, type VideoGenerator, type VideoRequest } from "@vibeframe/ai-providers";

import {
  SIMULATED_VIDEO_PROVIDERS,
  countRequestLog,
  createFakeProviderNetwork,
  simulateAsyncVideoProvider,
  type FakeProviderNetwork,
  type SimulateAsyncVideoOptions,
  type SimulatedVideoProvider,
} from "./fake-provider-network.js";

const REQUEST: VideoRequest = { prompt: "a paper boat drifts", durationSec: 5, aspectRatio: "16:9" };

let net: FakeProviderNetwork;
let dir: string;

beforeEach(() => {
  net = createFakeProviderNetwork();
  net.install();
  dir = mkdtempSync(join(tmpdir(), "vibe-sim-video-"));
});

afterEach(() => {
  net.uninstall();
  rmSync(dir, { recursive: true, force: true });
});

const open = (provider: SimulatedVideoProvider): Promise<VideoGenerator> => createVideoGenerator(provider, "test-key");
const simulate = (options: SimulateAsyncVideoOptions = {}) => simulateAsyncVideoProvider(net, options);

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error("expected a ProviderError");
}

describe("job lifecycle", () => {
  it.each(SIMULATED_VIDEO_PROVIDERS)("%s runs for pollsUntilDone polls, then completes with a downloadable video", async (provider) => {
    const sim = simulate({ pollsUntilDone: 2 });
    const generator = await open(provider);
    const job = await generator.submitVideo(REQUEST);
    expect(job.id).toMatch(new RegExp(`^sim-${provider}-`));

    expect((await generator.getVideoJob(job)).status).not.toBe("completed");
    expect((await generator.getVideoJob(job)).status).not.toBe("completed");
    const done = await generator.getVideoJob(job);
    expect(done.status).toBe("completed");
    expect(done.usage).toBeDefined();
    expect(Buffer.from(await generator.downloadVideo(job, done))).toEqual(sim.video);

    expect(sim.counts[provider]).toEqual({ submits: 1, polls: 3, cancels: 0, downloads: 1 });
  });

  it("holds jobs running until release()", async () => {
    const sim = simulate({ held: true, pollsUntilDone: 0 });
    const generator = await open("runway");
    const job = await generator.submitVideo(REQUEST);
    for (let i = 0; i < 3; i++) expect((await generator.getVideoJob(job)).status).toBe("processing");
    sim.release();
    expect((await generator.getVideoJob(job)).status).toBe("completed");
  });

  it("holds jobs running until the gate file exists", async () => {
    const gateFile = join(dir, "release");
    simulate({ gateFile, pollsUntilDone: 0 });
    const generator = await open("grok");
    const job = await generator.submitVideo(REQUEST);
    expect((await generator.getVideoJob(job)).status).toBe("pending");
    writeFileSync(gateFile, "");
    expect((await generator.getVideoJob(job)).status).toBe("completed");
  });
});

describe("submit", () => {
  it.each(SIMULATED_VIDEO_PROVIDERS)("%s records a submit that then times out, without a job id or a resend", async (provider) => {
    const sim = simulate({ submit: "timeout-after-accept" });
    const generator = await open(provider);
    const error = await rejection(generator.submitVideo(REQUEST));
    expect(error.kind).toBe("unconfirmed");
    expect(sim.counts[provider].submits).toBe(1);
  });

  it("sends exactly one submit on a thrown network error, with or without withSingleAttempt", async () => {
    const sim = simulate({ submit: "network-error-after-accept" });
    for (const provider of SIMULATED_VIDEO_PROVIDERS) {
      const generator = await open(provider);
      const plain = await rejection(generator.submitVideo(REQUEST));
      expect(plain.kind).toBe("unconfirmed");
      expect(sim.counts[provider].submits).toBe(1);
      const error = await rejection(withSingleAttempt(() => generator.submitVideo(REQUEST)));
      expect(error.kind).toBe("unconfirmed");
      expect(sim.counts[provider].submits).toBe(2);
    }
  });
});

describe("cancel", () => {
  it("Runway cancels a running job, which then polls as cancelled", async () => {
    const sim = simulate({ held: true, cancel: "ok" });
    const generator = await open("runway");
    const job = await generator.submitVideo(REQUEST);
    await generator.cancelVideoJob?.(job);
    expect((await generator.getVideoJob(job)).status).toBe("cancelled");
    expect(sim.counts.runway.cancels).toBe(1);
  });

  it("Runway refuses the cancel and the job keeps running", async () => {
    const sim = simulate({ held: true, cancel: "refuse" });
    const generator = await open("runway");
    const job = await generator.submitVideo(REQUEST);
    const error = await rejection(generator.cancelVideoJob!(job));
    expect(error.status).toBe(400);
    expect((await generator.getVideoJob(job)).status).toBe("processing");
    expect(sim.counts.runway.cancels).toBe(1);
  });

  it("Grok has no cancel API", async () => {
    simulate();
    expect((await open("grok")).cancelVideoJob).toBeUndefined();
  });
});

describe("download", () => {
  async function fetched(options: SimulateAsyncVideoOptions) {
    const sim = simulate({ ...options, pollsUntilDone: 0 });
    const generator = await open("runway");
    const job = await generator.submitVideo(REQUEST);
    const state = await generator.getVideoJob(job);
    expect(state.status).toBe("completed");
    const download = await generator.fetchVideo!(job, state);
    return { sim, download, sha256: createHash("sha256").update(download.bytes).digest("hex") };
  }

  it("serves the whole video with its declared size and digest", async () => {
    const { sim, download, sha256 } = await fetched({ download: "ok" });
    expect(Buffer.from(download.bytes)).toEqual(sim.video);
    expect(download.declaredBytes).toBe(sim.video.length);
    expect(download.declaredSha256).toBe(sim.sha256);
    expect(sha256).toBe(sim.sha256);
    expect(sim.counts.runway.downloads).toBe(1);
  });

  it("serves fewer bytes than it declares when truncated", async () => {
    const { sim, download } = await fetched({ download: "truncated" });
    expect(download.bytes.length).toBeLessThan(download.declaredBytes!);
    expect(download.declaredBytes).toBe(sim.video.length);
  });

  it("declares a digest the bytes do not match when corrupt", async () => {
    const { sim, download, sha256 } = await fetched({ download: "corrupt-digest" });
    expect(download.bytes.length).toBe(download.declaredBytes);
    expect(sha256).toBe(sim.sha256);
    expect(download.declaredSha256).not.toBe(sha256);
  });
});

describe("request log", () => {
  it("appends every request as a JSON line, counted the same as in memory", async () => {
    const requestLog = join(dir, "requests.jsonl");
    const sim = simulate({ requestLog, pollsUntilDone: 1 });
    for (const provider of SIMULATED_VIDEO_PROVIDERS) {
      const generator = await open(provider);
      const job = await generator.submitVideo(REQUEST);
      await generator.getVideoJob(job);
      const state = await generator.getVideoJob(job);
      await generator.downloadVideo(job, state);
    }

    const lines = readFileSync(requestLog, "utf-8").trim().split("\n").map((line) => JSON.parse(line) as { provider: string; kind: string; jobId?: string });
    expect(lines.map((l) => `${l.provider} ${l.kind}`)).toEqual([
      "runway submit",
      "runway poll",
      "runway poll",
      "runway download",
      "grok submit",
      "grok poll",
      "grok poll",
      "grok download",
    ]);
    expect(lines.filter((l) => l.kind !== "submit").every((l) => typeof l.jobId === "string")).toBe(true);
    expect(countRequestLog(requestLog)).toEqual(sim.counts);
    expect(countRequestLog(join(dir, "missing.jsonl")).runway.submits).toBe(0);
  });
});
