/**
 * The four deterministic verdicts on real files, measured with ffprobe and
 * FFmpeg. The clips are made once for the file from tiny lavfi sources: a
 * 2-second 64x36 H.264 clip without audio, the same with an AAC tone, the
 * silent one in a QuickTime container, and a 64x36 PNG still. Each
 * requirement kind has a passing and a failing case, each check carries
 * what was expected and what was found, and the same inputs give the same
 * verdicts twice. A file with a valid MP4 signature that ffprobe cannot
 * read, and one whose container parses but whose stream does not decode,
 * fail integrity, and compliance is then skipped with that reason.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { OutcomeContract, OutcomeRequirements, OutcomeVerdicts } from "./outcome.js";
import { firstFailedVerdict, outcomeStatus, validateOutcome } from "./outcome-validate.js";

let dir: string;
const clip = { silent: "", audio: "", mov: "", still: "", corrupt: "", undecodable: "", empty: "", unknown: "" };

function ffmpeg(args: string[]): void {
  const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "utf-8" });
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")}: ${result.stderr}`);
}

const SOURCE = ["-f", "lavfi", "-i", "testsrc=size=64x36:rate=24:duration=2"];
const H264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];

beforeAll(() => {
  if (!ffmpegToolsAvailable()) return;
  dir = mkdtempSync(join(tmpdir(), "vibe-outcome-validate-"));
  for (const name of Object.keys(clip) as Array<keyof typeof clip>) {
    clip[name] = join(dir, { silent: "silent.mp4", audio: "audio.mp4", mov: "silent.mov", still: "still.png", corrupt: "corrupt.mp4", undecodable: "undecodable.mp4", empty: "empty.mp4", unknown: "unknown.mp4" }[name]);
  }
  ffmpeg([...SOURCE, ...H264, clip.silent]);
  ffmpeg([...SOURCE, "-f", "lavfi", "-i", "sine=frequency=440:duration=2", ...H264, "-c:a", "aac", "-shortest", clip.audio]);
  ffmpeg([...SOURCE, ...H264, clip.mov]);
  ffmpeg(["-f", "lavfi", "-i", "testsrc=size=64x36:rate=1:duration=1", "-frames:v", "1", "-update", "1", clip.still]);

  // A valid MP4 signature (an ftyp box) followed by bytes that are no MP4 at all.
  const ftyp = Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from("ftypisom"), 0x00, 0x00, 0x02, 0x00, ...Buffer.from("isomiso2")]);
  writeFileSync(clip.corrupt, Buffer.concat([ftyp, Buffer.alloc(4096, 0x5a)]));
  // A real MP4 whose container parses but whose coded frames were overwritten.
  const bytes = Buffer.from(readFileSync(clip.silent));
  const mdat = bytes.indexOf("mdat");
  bytes.fill(0x5a, mdat + 40, mdat + 40 + Math.floor((bytes.length - mdat) / 2));
  writeFileSync(clip.undecodable, bytes);
  writeFileSync(clip.empty, Buffer.alloc(0));
  writeFileSync(clip.unknown, Buffer.from("not media at all, just text that ends in .mp4\n"));
}, 60_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const judge = (path: string, contract: OutcomeContract, mimeType = "video/mp4") => validateOutcome({ outputs: [{ path, mimeType }] }, contract);

async function complianceCheck(path: string, requirements: OutcomeRequirements, mimeType?: string) {
  const { verdicts } = await judge(path, { requirements }, mimeType);
  expect(verdicts.execution.status).toBe("passed");
  expect(verdicts.integrity.status).toBe("passed");
  expect(verdicts.compliance.checks).toHaveLength(1);
  return { verdict: verdicts.compliance, check: verdicts.compliance.checks[0] };
}

describe.skipIf(!ffmpegToolsAvailable())("outcome validation on real files", () => {
  it("passes every verdict for a whole clip that meets the contract, with expected and actual on every check", async () => {
    const contract: OutcomeContract = {
      requirements: { format: "video/mp4", resolution: { width: 64, height: 36 }, aspectRatio: "16:9", durationSeconds: { min: 1.5, max: 2.5 }, audio: "absent", artifactCount: 1 },
    };
    const { verdicts, outputs } = await judge(clip.silent, contract);
    expect(Object.keys(verdicts)).toEqual(["execution", "integrity", "technical", "compliance"]);
    for (const verdict of Object.values(verdicts)) expect(verdict.status).toBe("passed");
    expect(verdicts.integrity.checks.map((c) => c.name)).toEqual(["exists", "non_empty", "signature", "probe", "decode"]);
    expect(verdicts.compliance.checks.map((c) => c.name)).toEqual(["format", "resolution", "aspect_ratio", "duration", "audio", "artifact_count"]);
    for (const verdict of Object.values(verdicts)) {
      for (const c of verdict.checks) {
        expect(typeof c.expected).toBe("string");
        expect(typeof c.actual).toBe("string");
      }
    }
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ mimeType: "video/mp4", width: 64, height: 36 });
    expect(outcomeStatus(verdicts)).toBe("completed");
  });

  it("format: passes on the MIME type of the bytes, fails on another", async () => {
    expect((await complianceCheck(clip.silent, { format: "video/mp4" })).check).toMatchObject({ name: "format", status: "passed", expected: "video/mp4" });
    const failed = await complianceCheck(clip.mov, { format: "video/mp4" }, "video/quicktime");
    expect(failed.check).toMatchObject({ name: "format", status: "failed", expected: "video/mp4" });
    expect(failed.check.actual).toMatch(/^video\/quicktime/);
    expect(failed.verdict.status).toBe("failed");
  });

  it("resolution: passes on the exact size, fails on another", async () => {
    expect((await complianceCheck(clip.silent, { resolution: { width: 64, height: 36 } })).check).toMatchObject({ status: "passed", expected: "64x36", actual: "64x36" });
    expect((await complianceCheck(clip.silent, { resolution: { width: 1280, height: 720 } })).check).toMatchObject({ status: "failed", expected: "1280x720", actual: "64x36" });
    expect((await complianceCheck(clip.still, { resolution: { width: 64, height: 36 } }, "image/png")).check).toMatchObject({ status: "passed", actual: "64x36" });
  });

  it("aspect ratio: passes within the tolerance, fails on another ratio", async () => {
    expect((await complianceCheck(clip.silent, { aspectRatio: "16:9" })).check).toMatchObject({ name: "aspect_ratio", status: "passed", actual: "16:9 (64x36)" });
    expect((await complianceCheck(clip.silent, { aspectRatio: "4:3" })).check).toMatchObject({ name: "aspect_ratio", status: "failed", actual: "16:9 (64x36)" });
    expect((await complianceCheck(clip.still, { aspectRatio: "9:16" }, "image/png")).check.status).toBe("failed");
  });

  it("duration minimum: passes at or above it, fails below it", async () => {
    expect((await complianceCheck(clip.silent, { durationSeconds: { min: 2 } })).check).toMatchObject({ name: "duration", status: "passed", actual: "2.000 s" });
    const below = (await complianceCheck(clip.silent, { durationSeconds: { min: 3 } })).check;
    expect(below).toMatchObject({ name: "duration", status: "failed", actual: "2.000 s" });
    expect(below.expected).toContain("at least 3 s");
  });

  it("duration maximum: passes at or below it, fails above it", async () => {
    expect((await complianceCheck(clip.silent, { durationSeconds: { max: 2 } })).check.status).toBe("passed");
    const above = (await complianceCheck(clip.silent, { durationSeconds: { max: 1 } })).check;
    expect(above).toMatchObject({ status: "failed", actual: "2.000 s" });
    expect(above.expected).toContain("at most 1 s");
  });

  it("duration range: a 2-second clip fails a 4 to 6 second range with both recorded", async () => {
    const { verdict, check } = await complianceCheck(clip.silent, { durationSeconds: { min: 4, max: 6 } });
    expect(check).toMatchObject({ name: "duration", status: "failed", expected: "4 to 6 s, inclusive, with 0.1 s tolerance", actual: "2.000 s" });
    expect(verdict.reason).toContain("duration (expected 4 to 6 s");
  });

  it("audio required: passes with an audio stream, fails without", async () => {
    expect((await complianceCheck(clip.audio, { audio: "required" })).check).toMatchObject({ name: "audio", status: "passed", expected: "an audio stream", actual: "1 audio stream(s)" });
    expect((await complianceCheck(clip.silent, { audio: "required" })).check).toMatchObject({ status: "failed", actual: "no audio stream" });
  });

  it("audio absent: passes without an audio stream, fails with one", async () => {
    expect((await complianceCheck(clip.silent, { audio: "absent" })).check).toMatchObject({ status: "passed", expected: "no audio stream", actual: "no audio stream" });
    expect((await complianceCheck(clip.audio, { audio: "absent" })).check).toMatchObject({ status: "failed", actual: "1 audio stream(s)" });
  });

  it("artifact count: passes when enough artifacts arrived, fails when fewer did", async () => {
    expect((await complianceCheck(clip.silent, { artifactCount: 1 })).check).toMatchObject({ name: "artifact_count", status: "passed", expected: "1", actual: "1" });
    const fewer = await complianceCheck(clip.silent, { artifactCount: 2 });
    expect(fewer.check).toMatchObject({ status: "failed", expected: "2", actual: "1" });
  });

  it("an unmet requirement on whole media is partial, not failed", async () => {
    const { verdicts } = await judge(clip.silent, { requirements: { durationSeconds: { min: 4, max: 6 } } });
    expect(verdicts.integrity.status).toBe("passed");
    expect(verdicts.technical.status).toBe("passed");
    expect(verdicts.compliance.status).toBe("failed");
    expect(outcomeStatus(verdicts)).toBe("partial");
    expect(firstFailedVerdict(verdicts)).toBe("compliance");
  });

  it("a file with a valid MP4 signature that ffprobe cannot read fails integrity, and compliance is skipped with that reason", async () => {
    const { verdicts } = await judge(clip.corrupt, { requirements: { durationSeconds: { min: 1 } } });
    expect(verdicts.execution.status).toBe("passed");
    expect(verdicts.integrity.status).toBe("failed");
    const signature = verdicts.integrity.checks.find((c) => c.name === "signature");
    expect(signature).toMatchObject({ status: "passed", actual: "video/mp4" });
    const probe = verdicts.integrity.checks.find((c) => c.name === "probe");
    expect(probe?.status).toBe("failed");
    expect(probe?.actual).not.toContain(dir);
    expect(verdicts.compliance.status).toBe("skipped");
    expect(verdicts.compliance.reason).toContain("integrity failed");
    expect(verdicts.compliance.checks).toEqual([]);
    expect(outcomeStatus(verdicts)).toBe("failed");
  });

  it("a file whose container parses but whose stream does not decode fails integrity at the decode check", async () => {
    const { verdicts } = await judge(clip.undecodable, { requirements: { audio: "absent" } });
    const names = verdicts.integrity.checks.map((c) => `${c.name}:${c.status}`);
    expect(names).toEqual(["exists:passed", "non_empty:passed", "signature:passed", "probe:passed", "decode:failed"]);
    expect(verdicts.integrity.checks.at(-1)?.actual).not.toMatch(/0x[0-9a-f]{6,}/);
    expect(verdicts.compliance.status).toBe("skipped");
    expect(outcomeStatus(verdicts)).toBe("failed");
  });

  it("an empty file and a file of unknown bytes fail integrity", async () => {
    const empty = await judge(clip.empty, {});
    expect(empty.verdicts.integrity.checks.at(-1)).toMatchObject({ name: "non_empty", status: "failed", actual: "0 bytes" });
    const unknown = await judge(clip.unknown, {});
    expect(unknown.verdicts.integrity.checks.at(-1)).toMatchObject({ name: "signature", status: "failed", actual: "application/octet-stream" });
    const missing = await judge(join(dir, "missing.mp4"), {});
    expect(missing.verdicts.integrity.checks).toEqual([{ name: "exists", status: "failed", expected: "the output file exists", actual: "missing" }]);
    expect(missing.outputs).toEqual([]);
  });

  it("a failed run fails execution and skips the other three", async () => {
    const { verdicts, outputs, technicalChecks } = await validateOutcome(
      { error: { code: "PROVIDER_ERROR", message: "The provider refused the key.", kind: "auth" }, outputs: [] },
      { requirements: { durationSeconds: { min: 1 } } },
    );
    expect(verdicts.execution).toMatchObject({ status: "failed", reason: "The provider refused the key.", checks: [{ name: "run", status: "failed", actual: "failed: PROVIDER_ERROR (auth)" }] });
    for (const name of ["integrity", "technical", "compliance"] as const) expect(verdicts[name].status).toBe("skipped");
    expect(outputs).toEqual([]);
    expect(technicalChecks).toEqual([]);
    expect(outcomeStatus(verdicts)).toBe("failed");
  });

  it("a contract without requirements skips compliance and completes", async () => {
    const { verdicts } = await judge(clip.silent, {});
    expect(verdicts.compliance).toEqual({ status: "skipped", reason: "The contract states no requirements.", checks: [] });
    expect(outcomeStatus(verdicts)).toBe("completed");
  });

  it("gives identical verdicts on repeat", async () => {
    const contract: OutcomeContract = { requirements: { format: "video/mp4", durationSeconds: { min: 4, max: 6 }, audio: "required", artifactCount: 2 } };
    const runs: OutcomeVerdicts[] = [];
    for (const path of [clip.silent, clip.silent, clip.corrupt, clip.corrupt, clip.undecodable, clip.undecodable]) runs.push((await judge(path, contract)).verdicts);
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[3]).toEqual(runs[2]);
    expect(runs[5]).toEqual(runs[4]);
  });
});
