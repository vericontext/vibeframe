/**
 * The mock video provider of video.generate with real FFmpeg: a mock image
 * becomes a mock clip as a durable job in an in-process engine, down the
 * sync path (queued, running, completed; no external submit), with a
 * schema-valid receipt, an exact zero estimate and cost, and no take. The
 * clip is H.264/yuv420p at the image's size rounded down to even, and the
 * same request gives the same bytes. A local-only policy lets it run.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { openJobStore, type Job, type JobStore } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { createJobEngine, type JobEngine } from "../runtime/engine.js";
import type { ExecutionResult, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";
import { renderMockPng } from "./mock-image.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let root: string;
let stateDir: string;
let cwd: string;
let store: JobStore | undefined;
let engine: JobEngine | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-mock-video-"));
  stateDir = join(root, "state");
  cwd = join(root, "work");
  mkdirSync(cwd);
});

afterEach(() => {
  engine?.halt();
  engine = undefined;
  store?.close();
  store = undefined;
  rmSync(root, { recursive: true, force: true });
});

function startEngine(): JobEngine {
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 2, pollIntervalMs: 1000 });
  return engine;
}

async function runJob(operation: string, params: Record<string, unknown>): Promise<Job> {
  const submitted = await engine!.submit({ operation, params, cwd, via: "cli" });
  if (!submitted.ok) throw new Error(`submit refused: ${submitted.failure.code} ${submitted.failure.error}`);
  await engine!.tick();
  await engine!.idle();
  return store!.getJob(submitted.job.id)!;
}

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

/** codec, pixel format, width, height, and duration of the first video stream. */
function probe(path: string): { codec: string; pixFmt: string; size: string; duration: number } {
  const out = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,pix_fmt,width,height,duration", "-of", "json", path]);
  const stream = (JSON.parse(out.stdout.toString()) as { streams: Array<Record<string, string | number>> }).streams[0];
  return { codec: String(stream.codec_name), pixFmt: String(stream.pix_fmt), size: `${stream.width}x${stream.height}`, duration: Number(stream.duration) };
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe.skipIf(!ffmpegToolsAvailable())("video.generate with the mock provider", () => {
  it("turns a mock image into a mock clip as a sync job with a schema-valid receipt and no cost", async () => {
    startEngine();
    const image = await runJob("image.generate", { provider: "mock", prompt: "first frame", width: 65, height: 37, output: "frame.png" });
    expect(image.state).toBe("completed");

    const video = await runJob("video.generate", { provider: "mock", prompt: "the frame, held", image: "frame.png", output: "clips/clip.mp4", duration: 1 });
    expect(video.state).toBe("completed");
    expect(video.history.map((h) => h.to)).toEqual(["queued", "running", "completed"]);
    expect(video.external).toBeFalsy();
    expect(video.estimate).toEqual({ status: "estimated", usd: "0.00", basis: "none", source: "mock:mock" });

    const receipt = video.receipt!;
    expect(validateReceipt(receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);
    const clip = join(cwd, "clips", "clip.mp4");
    expect(receipt).toMatchObject({
      operation: "video.generate",
      status: "completed",
      provider: "mock",
      model: null,
      jobId: video.id,
      cost: { usd: 0, currency: "USD", basis: "none", verified: true },
      accounting: { cost: { status: "confirmed", usd: "0.00", basis: "none" } },
      validation: { technical: { status: "passed" } },
    });
    expect(receipt.takeId).toBeUndefined();
    expect(receipt.inputs).toHaveLength(1);
    expect(receipt.inputs[0]).toMatchObject({ role: "input", path: join(cwd, "frame.png"), mimeType: "image/png", width: 65, height: 37 });
    expect(receipt.inputs[0].hash).toEqual(image.receipt!.outputs[0].hash);
    expect(receipt.outputs).toEqual([
      expect.objectContaining({ role: "output", path: clip, mediaType: "video", mimeType: "video/mp4", width: 64, height: 36, hash: { algorithm: "sha256", value: sha256(clip) } }),
    ]);
    expect(receipt.validation.technical.checks.map((c) => [c.name, c.status])).toEqual([
      ["exists", "passed"],
      ["mime", "passed"],
      ["dimensions", "passed"],
    ]);
    expect(video.artifacts).toEqual([{ hash: receipt.outputs[0].hash, bytes: receipt.outputs[0].bytes, mimeType: "video/mp4", path: clip }]);

    const probed = probe(clip);
    expect(probed).toMatchObject({ codec: "h264", pixFmt: "yuv420p", size: "64x36" });
    expect(probed.duration).toBeCloseTo(1, 1);
  });

  it("writes the same bytes for the same request, and defaults to a short clip", async () => {
    writeFileSync(join(cwd, "frame.png"), renderMockPng({ prompt: "still", width: 48, height: 32 }));
    const params = { provider: "mock", prompt: "held", image: "frame.png" };
    const first = receiptOf(await executeOperation({ operation: "video.generate", params: { ...params, output: "a.mp4" } }, { cwd, via: "cli" }));
    const second = receiptOf(await executeOperation({ operation: "video.generate", params: { ...params, output: "b.mov" } }, { cwd, via: "cli" }));
    const third = receiptOf(await executeOperation({ operation: "video.generate", params: { ...params, output: "c.mp4" } }, { cwd, via: "cli" }));
    expect(first.status).toBe("completed");
    expect(second.outputs[0].mimeType).toBe("video/quicktime");
    expect(third.outputs[0].hash.value).toBe(first.outputs[0].hash.value);
    expect(probe(join(cwd, "a.mp4")).duration).toBeCloseTo(2, 1);
  });

  it("runs under a local-only policy that refuses a real video provider", async () => {
    writePolicy(stateDir, { localOnly: true });
    startEngine();
    writeFileSync(join(cwd, "frame.png"), renderMockPng({ prompt: "still", width: 16, height: 16 }));
    const mock = await runJob("video.generate", { provider: "mock", prompt: "held", image: "frame.png", output: "clip.mp4", duration: 1 });
    expect(mock.state).toBe("completed");
    expect(mock.policy).toMatchObject({ outcome: "allowed" });

    const real = await engine!.submit({ operation: "video.generate", params: { provider: "runway", prompt: "held", image: "frame.png" }, cwd, via: "cli" });
    expect(real.ok).toBe(false);
    if (real.ok) return;
    expect(real.failure).toMatchObject({ code: "POLICY_DENIED", data: { rule: "local_only" } });
    expect(store!.listJobs()).toHaveLength(1);
  });
});
