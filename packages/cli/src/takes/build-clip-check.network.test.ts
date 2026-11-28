/**
 * The build's check of each clip it receives, over the real build, provider,
 * and slot paths (only `fetch` is faked; the clips are real video files).
 *
 * The contract: a clip that is mostly black or never moves is reported on
 * its beat, as a warning, and as next actions (look at the beat's takes,
 * free; replace the clip, which asks first); the build still succeeds. The
 * check is recorded with the slot, so the next build reports it without
 * running it again, and a replaced clip is checked afresh.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_GROK_TICKS, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { readAssetMetadata } from "../commands/_shared/build-asset-metadata.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

let clipsDir: string;
const clips: Record<string, Buffer> = {};
let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

function makeClip(name: string, source: string): void {
  const path = join(clipsDir, `${name}.mp4`);
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `${source}${source.includes("=") ? ":" : "="}s=320x180:r=24:d=5`, "-pix_fmt", "yuv420p", path]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
  clips[name] = readFileSync(path);
}

beforeAll(() => {
  if (!hasFfmpeg) return;
  clipsDir = mkdtempSync(join(tmpdir(), "vibe-clip-src-"));
  makeClip("good", "testsrc2");
  makeClip("black", "color=c=black");
});
afterAll(() => {
  if (clipsDir) rmSync(clipsDir, { recursive: true, force: true });
});

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-clip-check-build-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    "---\nproject: check\nproviders:\n  video: grok\n---\n\n" +
      "## Beat lit - Lit\n\n```yaml\nduration: 5\nvideo: good\n```\n\n" +
      "## Beat dark - Dark\n\n```yaml\nduration: 5\nvideo: black\n```\n"
  );
  net = createFakeProviderNetwork();
  // The prompt names the clip the provider renders.
  net.on("POST", "api.x.ai", /^\/v1\/videos\/generations$/, (req) =>
    jsonResponse({ request_id: (req.body as { prompt: string }).prompt })
  );
  net.on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, (req) =>
    jsonResponse({
      status: "done",
      model: "grok-imagine-video-1.5",
      video: { url: `https://fake.media/${req.path.split("/").at(-1)}.mp4`, duration: 5 },
      usage: { cost_in_usd_ticks: FAKE_GROK_TICKS },
    })
  );
  net.on("GET", "fake.media", /^\/[a-z]+\.mp4$/, (req) => new Response(new Uint8Array(clips[req.path.slice(1, -4)])));
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

describe.skipIf(!hasFfmpeg)("the build checks each clip", () => {
  it("reports a black clip on its beat, as a warning, and as next actions, and still succeeds", async () => {
    const report = await executeSceneBuild({ projectDir, stage: "assets" });

    expect(report.success).toBe(true);
    const beat = (id: string) => report.beats.find((b) => b.beatId === id)!;
    expect(beat("lit").videoCheck?.issues).toEqual([]);
    expect(beat("dark").videoCheck?.issues).toEqual([expect.objectContaining({ code: "CLIP_BLACK", severity: "error" })]);
    expect(report.warnings).toContainEqual(expect.stringMatching(/^Beat "dark" clip: The clip is mostly black/));
    expect(report.nextActions?.map((a) => [a.id, a.safeToAutoRun, a.requiresConfirmation])).toEqual([
      ["clip-takes-dark", true, false],
      ["clip-redo-dark", false, true],
    ]);
    expect(report.nextActions?.[0].command).toBe(`vibe take list --project ${projectDir} --beat dark --kind video --json`);
  });

  it("records the check with the slot, and a new clip in the slot is checked again", async () => {
    await executeSceneBuild({ projectDir, stage: "assets" });
    const recorded = readAssetMetadata(projectDir, "video", "dark")?.check;
    expect(recorded?.issues).toHaveLength(1);

    const again = await executeSceneBuild({ projectDir, stage: "assets" });
    expect(again.beats.find((b) => b.beatId === "dark")?.videoCheck).toEqual(recorded);

    // The provider now renders a good clip for the same prompt; --force remakes the slot.
    clips.black = clips.good;
    const remade = await executeSceneBuild({ projectDir, stage: "assets", force: true });
    expect(remade.beats.find((b) => b.beatId === "dark")?.videoCheck?.issues).toEqual([]);
    expect(remade.nextActions ?? []).toEqual([]);
  });
});
