import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkClip } from "./clip-check.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
let dir: string;

/** Make a 640x360 clip from an ffmpeg lavfi source. */
function clip(name: string, source: string, seconds: number): string {
  const path = join(dir, `${name}.mp4`);
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `${source}${source.includes("=") ? ":" : "="}s=640x360:r=24:d=${seconds}`, "-pix_fmt", "yuv420p", path]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
  return path;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-clip-check-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe.skipIf(!hasFfmpeg)("checkClip", () => {
  it("passes a moving clip of the length asked for", async () => {
    const check = await checkClip(clip("moving", "testsrc2", 5), { expectedDurationSec: 5 });
    expect(check.issues).toEqual([]);
    expect(check.durationSec).toBeCloseTo(5, 1);
  });

  it("calls a mostly black clip an error", async () => {
    const check = await checkClip(clip("black", "color=c=black", 5));
    expect(check.issues).toEqual([expect.objectContaining({ code: "CLIP_BLACK", severity: "error" })]);
  });

  it("calls a clip that never moves an error", async () => {
    const check = await checkClip(clip("still", "color=c=steelblue", 5));
    expect(check.issues.map((issue) => [issue.code, issue.severity])).toEqual([["CLIP_STATIC", "error"]]);
  });

  it("warns when the clip is well short of what was asked", async () => {
    const check = await checkClip(clip("short", "testsrc2", 3), { expectedDurationSec: 5 });
    expect(check.issues).toEqual([expect.objectContaining({ code: "CLIP_SHORT", severity: "warning" })]);
    // Within a second of what was asked is fine.
    expect((await checkClip(clip("near", "testsrc2", 4.5), { expectedDurationSec: 5 })).issues).toEqual([]);
  });

  it("calls a file that is not a video unreadable", async () => {
    const path = join(dir, "broken.mp4");
    writeFileSync(path, "not a video");
    const check = await checkClip(path);
    expect(check.issues).toEqual([expect.objectContaining({ code: "CLIP_UNREADABLE", severity: "error" })]);
  });
});
