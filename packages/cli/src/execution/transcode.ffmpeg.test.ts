/**
 * media.transcode with real FFmpeg: a video is re-encoded to H.264 in the
 * container its output extension names, with even dimensions and AAC audio
 * when the source has audio, and the receipt validates against the
 * committed receipt schema. A file name full of shell metacharacters
 * reaches FFmpeg as one literal argument. Refusals (an image input, an
 * existing output, an unsupported container) write nothing.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { ExecutionResult, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";
import { renderMockPng } from "./mock-image.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let cwd: string;

beforeEach(() => {
  if (!ffmpegToolsAvailable()) return;
  cwd = mkdtempSync(join(tmpdir(), "vibe-transcode-"));
  // An odd-sized clip with a tone (4:4:4, which allows odd sides), and a silent even-sized one.
  ffmpeg("-f", "lavfi", "-i", "color=c=teal:s=65x37:r=24:d=1", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv444p", "-c:a", "aac", "-shortest", join(cwd, "tone.mp4"));
  ffmpeg("-f", "lavfi", "-i", "testsrc2=s=64x36:r=24:d=1", "-c:v", "mpeg4", join(cwd, "silent.mov"));
});

afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

function ffmpeg(...args: string[]): void {
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
}

/** codec, pixel format, width, height of each stream, one per line. */
function streams(path: string): string[] {
  const out = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,pix_fmt,width,height", "-of", "csv=p=0", path]);
  return out.stdout.toString().trim().split("\n");
}

function receiptOf(result: ExecutionResult): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

const transcode = (params: Record<string, unknown>) => executeOperation({ operation: "media.transcode", params }, { cwd, via: "cli" });

describe.skipIf(!ffmpegToolsAvailable())("media.transcode", () => {
  it("re-encodes to H.264 in an .mov container with even dimensions and AAC audio, with a schema-valid receipt", async () => {
    const receipt = receiptOf(await transcode({ input: "tone.mp4", output: "out/tone.mov" }));
    expect(validateReceipt(receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);

    const output = join(cwd, "out", "tone.mov");
    expect(receipt).toMatchObject({
      operation: "media.transcode",
      status: "completed",
      provider: null,
      model: null,
      cost: { usd: 0, currency: "USD", basis: "none", verified: true },
      accounting: { cost: { status: "confirmed", usd: "0.00", basis: "none" } },
      validation: { technical: { status: "passed" } },
    });
    expect(receipt.inputs).toEqual([expect.objectContaining({ role: "input", path: join(cwd, "tone.mp4"), mimeType: "video/mp4", width: 65, height: 37 })]);
    expect(receipt.outputs).toEqual([
      {
        role: "output",
        path: output,
        hash: { algorithm: "sha256", value: createHash("sha256").update(readFileSync(output)).digest("hex") },
        bytes: statSync(output).size,
        mediaType: "video",
        mimeType: "video/quicktime",
        width: 64,
        height: 36,
      },
    ]);
    expect(streams(output)).toEqual(["h264,64,36,yuv420p", "aac"]);
  });

  it("writes .mp4 from .mov, and keeps a silent source silent", async () => {
    const receipt = receiptOf(await transcode({ input: "silent.mov", output: "silent.mp4" }));
    expect(validateReceipt(receipt)).toBe(true);
    expect(receipt.outputs[0]).toMatchObject({ mimeType: "video/mp4", width: 64, height: 36 });
    expect(receipt.validation.technical.checks.map((c) => [c.name, c.status])).toEqual([
      ["exists", "passed"],
      ["mime", "passed"],
    ]);
    expect(streams(join(cwd, "silent.mp4"))).toEqual(["h264,64,36,yuv420p"]);
  });

  it("passes a file name with shell metacharacters to FFmpeg as one literal argument", async () => {
    const marker = join(cwd, "marker");
    const name = `a; touch ${marker}; $(touch ${marker}) \`touch ${marker}\` | && b.mp4`;
    const receipt = receiptOf(await transcode({ input: "tone.mp4", output: name }));
    expect(receipt.status).toBe("completed");
    expect(existsSync(join(cwd, name))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses an image input, an existing output, and a container it does not write, writing nothing", async () => {
    writeFileSync(join(cwd, "still.png"), renderMockPng({ prompt: "still", width: 8, height: 8 }));
    writeFileSync(join(cwd, "taken.mp4"), "x");
    const before = readdirSync(cwd).sort();
    for (const [params, mentions] of [
      [{ input: "still.png", output: "x.mp4" }, "image/png"],
      [{ input: "tone.mp4", output: "taken.mp4" }, "already exists"],
      [{ input: "tone.mp4", output: "x.webm" }, "unsupported output type"],
      [{ input: "tone.mp4", output: "x.gif" }, "unsupported output type"],
    ] as const) {
      const result = await transcode(params);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.code).toBe("USAGE_ERROR");
      expect(result.failure.error).toContain(mentions);
    }
    expect(readdirSync(cwd).sort()).toEqual(before);
    expect(readFileSync(join(cwd, "taken.mp4"), "utf-8")).toBe("x");
  });
});
