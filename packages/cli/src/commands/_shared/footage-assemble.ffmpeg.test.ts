/**
 * The footage cut with real FFmpeg: clips, one short narration, and a music
 * bed long enough for the whole film.
 *
 * The contract: the music bed plays to the end of the film. It is ducked
 * under the narration and comes back up after it; it does not stop when the
 * last narration ends.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executeFootageAssemble } from "./footage-assemble.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
let projectDir: string;

function ffmpeg(...args: string[]): void {
  const run = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
  if (run.status !== 0) throw new Error(run.stderr.toString());
}

beforeAll(() => {
  if (!hasFfmpeg) return;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-footage-audio-"));
  mkdirSync(join(projectDir, "assets"), { recursive: true });
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    "---\nproject: t\n---\n\n" +
      "## Beat one - One\n\n```yaml\nduration: 4\nnarration: Hello\nvideo: a\n```\n\n" +
      "## Beat two - Two\n\n```yaml\nduration: 4\nvideo: b\n```\n\n" +
      "## Beat three - Three\n\n```yaml\nduration: 4\nvideo: c\n```\n"
  );
  for (const beat of ["one", "two", "three"]) {
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4", "-pix_fmt", "yuv420p", join(projectDir, "assets", `video-${beat}.mp4`));
  }
  // One second of "speech" in the first beat only.
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=300:duration=1", join(projectDir, "assets", "narration-one.mp3"));
  // A steady bed longer than the film.
  ffmpeg("-f", "lavfi", "-i", "sine=frequency=500:duration=20", "-af", "volume=0.3", join(projectDir, "assets", "music.mp3"));
  // Five FFmpeg encodes: well under a second on a laptop, more than the default 5 s hook timeout on a shared CI runner.
}, 60_000);

afterAll(() => {
  if (projectDir) rmSync(projectDir, { recursive: true, force: true });
});

describe.skipIf(!hasFfmpeg)("footage cut audio", () => {
  it("keeps the music bed to the end after the last narration", async () => {
    const result = await executeFootageAssemble({ projectDir, fadeSec: 0.3 });
    expect(result.success).toBe(true);

    // Any silence of half a second or more, before the closing fade, means the bed stopped.
    const detect = spawnSync("ffmpeg", ["-nostats", "-i", result.outputPath, "-af", "silencedetect=noise=-50dB:d=0.5", "-f", "null", "-"]);
    const starts = [...detect.stderr.toString().matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Number(m[1]));
    const total = result.report?.totalDurationSec ?? 0;
    expect(total).toBeGreaterThan(10);
    expect(starts.filter((start) => start < total - 0.3 - 0.05)).toEqual([]);
    // A real ffmpeg cut of a 10+ second film: about 3 s alone, more beside the rest of the suite.
  }, 30_000);
});
