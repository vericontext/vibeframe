/**
 * The local media operations with real FFmpeg: a mock image is generated,
 * resized, thumbnailed, and probed through the contract, and each receipt's
 * artifacts are checked against the files on disk. Byte equality is not
 * asserted for FFmpeg outputs (encoders differ across builds); dimensions,
 * MIME, and hashes of what was written are.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { validateOutput } from "./artifacts.js";
import type { ExecutionResult, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";
import { renderMockPng } from "./mock-image.js";

let cwd: string;

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

const run = async (operation: string, params: Record<string, unknown>) => receiptOf(await executeOperation({ operation, params }, { cwd, via: "cli" }));

function probeSize(path: string): string {
  const out = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path]);
  return out.stdout.toString().trim();
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function ffmpeg(...args: string[]): void {
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
}

// Fixtures every test may read: a still and a short video.
beforeAll(() => {
  if (!ffmpegToolsAvailable()) return;
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-ffmpeg-"));
  writeFileSync(join(cwd, "still.png"), renderMockPng({ prompt: "fixture", width: 200, height: 100 }));
  ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=2", "-pix_fmt", "yuv420p", join(cwd, "clip.mp4"));
});

afterAll(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

describe.skipIf(!ffmpegToolsAvailable())("local media operations through the contract", () => {
  it("generates, resizes, thumbnails, and inspects with matching artifact records", async () => {
    const generated = await run("image.generate", { provider: "mock", prompt: "contract", width: 640, height: 360, output: "gen.png" });
    expect(generated.status).toBe("completed");
    expect(probeSize(join(cwd, "gen.png"))).toBe("640,360");

    const resized = await run("media.resize", { input: "gen.png", width: 320, height: 180, output: "small.png" });
    expect(resized).toMatchObject({ status: "completed", provider: null, model: null, cost: { usd: 0, basis: "none" } });
    expect(resized.inputs).toHaveLength(1);
    expect(resized.inputs[0]).toMatchObject({ role: "input", mimeType: "image/png", width: 640, height: 360 });
    expect(resized.inputs[0].hash).toEqual(generated.outputs[0].hash);
    const small = join(cwd, "small.png");
    expect(resized.outputs[0]).toMatchObject({ role: "output", path: small, mimeType: "image/png", mediaType: "image", width: 320, height: 180 });
    expect(resized.outputs[0].hash).toEqual({ algorithm: "sha256", value: sha256(small) });
    expect(resized.outputs[0].bytes).toBe(statSync(small).size);
    expect(probeSize(small)).toBe("320,180");
    expect(resized.validation.technical.status).toBe("passed");

    const thumb = await run("media.thumbnail", { input: "gen.png", width: 160, height: 90, output: "thumb.jpg" });
    const thumbPath = join(cwd, "thumb.jpg");
    expect(thumb).toMatchObject({ status: "completed", provider: null, model: null });
    expect(thumb.outputs[0]).toMatchObject({ mimeType: "image/jpeg", width: 160, height: 90 });
    expect(thumb.outputs[0].hash.value).toBe(sha256(thumbPath));
    expect(probeSize(thumbPath)).toBe("160,90");

    const inspected = await run("media.inspect", { input: "small.png" });
    expect(inspected).toMatchObject({ status: "completed", outputs: [], validation: { technical: { status: "skipped", checks: [] } } });
    expect(inspected.inputs[0].hash.value).toBe(sha256(small));
    const streams = (inspected.result as { streams: Array<{ width: number; height: number }> }).streams;
    expect(streams[0]).toMatchObject({ width: 320, height: 180 });
  });

  it("crops a video frame to cover the thumbnail size", async () => {
    const thumb = await run("media.thumbnail", { input: "clip.mp4", width: 128, height: 72, time: 1, output: "clip.jpg" });
    expect(thumb.status).toBe("completed");
    expect(thumb.inputs[0]).toMatchObject({ mediaType: "video", mimeType: "video/mp4", width: 320, height: 240 });
    expect(thumb.outputs[0]).toMatchObject({ mimeType: "image/jpeg", width: 128, height: 72 });
    expect(probeSize(join(cwd, "clip.jpg"))).toBe("128,72");
  });

  it("refuses a time for a still image", async () => {
    const result = await executeOperation({ operation: "media.thumbnail", params: { input: "still.png", width: 10, height: 10, time: 1, output: "never.png" } }, { cwd, via: "cli" });
    expect(result.ok).toBe(false);
    expect(existsSync(join(cwd, "never.png"))).toBe(false);
  });

  it("fails a receipt whose output does not match the request", async () => {
    const result = await validateOutput({ path: join(cwd, "still.png"), mimeType: "image/png", width: 640, height: 360 });
    expect(result.checks.find((c) => c.name === "dimensions")).toEqual({ name: "dimensions", status: "failed", expected: "640x360", actual: "200x100" });

    // A JPEG behind a .png name fails the MIME check.
    ffmpeg("-i", join(cwd, "still.png"), "-frames:v", "1", "-update", "1", join(cwd, "still.jpg"));
    writeFileSync(join(cwd, "liar.png"), readFileSync(join(cwd, "still.jpg")));
    const liar = await validateOutput({ path: join(cwd, "liar.png"), mimeType: "image/png" });
    expect(liar.checks.find((c) => c.name === "mime")).toMatchObject({ status: "failed", actual: "image/jpeg" });

    // An FFmpeg failure is a failed receipt, not a refusal: libx264 needs even dimensions.
    const odd = await run("media.resize", { input: "clip.mp4", width: 33, height: 33, output: "odd.mp4" });
    expect(odd.status).toBe("failed");
    expect(odd.error?.code).toBe("EXECUTION_FAILED");
    expect(odd.outputs).toEqual([]);
  });
});
