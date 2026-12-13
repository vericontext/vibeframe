/**
 * What a build clip is made from, over the real build, cache, provider, and
 * take paths (only `fetch` is faked).
 *
 * The contract: a clip is requested at the project's aspect, and its stills
 * at a matching size. A keyframe is the clip's first frame, so a provider
 * that takes an aspect ratio is asked for the clip's ratio; a keyframe made
 * before that is kept. A clip animated from a keyframe is tied to that
 * keyframe's bytes, not just its prompt: putting a different keyframe in the
 * slot (a promoted take, a regenerated still) regenerates the clip instead
 * of reusing the old one from the slot or the content cache. A clip built
 * before clips were tied to keyframe bytes is kept.
 */

import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_PNG, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { imageRatioForSize, keyframeCacheDescriptor, videoCacheDescriptor } from "../commands/_shared/build-cache.js";
import { readAssetMetadata, writeAssetMetadata } from "../commands/_shared/build-asset-metadata.js";
import { projectConfigJson } from "../commands/_shared/project-config.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";
import { createBuildPlan } from "../commands/_shared/build-plan.js";
import { executeImageGenerate } from "../commands/ai-image.js";
import { executeTakePromote } from "./promote.js";
import { listTakes, projectTakeStore } from "./take.js";

let projectDir: string;
let net: FakeProviderNetwork;
let images = 0;
const savedEnv = { ...process.env };

function project(aspect: "16:9" | "9:16", image = "openai"): void {
  writeFileSync(join(projectDir, "vibe.config.json"), projectConfigJson({ name: "inputs", aspect }));
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    `---\nproject: inputs\nproviders:\n  video: grok\n  image: ${image}\n---\n` +
    "\n## Beat pond - Pond\n\n```yaml\nduration: 5\nkeyframe: A paper boat on a still pond\nvideo: The boat drifts\n```\n"
  );
}

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "RUNWAY_API_SECRET", "ELEVENLABS_API_KEY"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai", OPENAI_API_KEY: "test-openai", GOOGLE_API_KEY: "test-google" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-video-inputs-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  images = 0;
  net = createFakeProviderNetwork();
  // Every still is different bytes, as a real regeneration would be.
  net.on("POST", "api.openai.com", /^\/v1\/images\/(generations|edits)$/, () =>
    jsonResponse({ data: [{ b64_json: Buffer.concat([FAKE_PNG, Buffer.from(`still-${++images}`)]).toString("base64") }] })
  );
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

const clipRequests = () => net.requests.filter((r) => r.method === "POST" && r.host === "api.x.ai");
const build = (force = false) => executeSceneBuild({ projectDir, stage: "assets", force });

describe("a clip is made at the project's aspect", () => {
  it("a 9:16 project asks for a 9:16 clip and a portrait keyframe", async () => {
    project("9:16");
    const report = await build();
    expect(report.success).toBe(true);
    expect(clipRequests().map((r) => (r.body as { aspect_ratio?: string }).aspect_ratio)).toEqual(["9:16"]);
    const still = net.requests.find((r) => r.host === "api.openai.com");
    expect((still?.body as { size?: string }).size).toBe("1024x1536");
  });

  it("a 16:9 project is unchanged: 16:9 clip, landscape keyframe", async () => {
    project("16:9");
    await build();
    expect(clipRequests().map((r) => (r.body as { aspect_ratio?: string }).aspect_ratio)).toEqual(["16:9"]);
    const still = net.requests.find((r) => r.host === "api.openai.com");
    expect((still?.body as { size?: string }).size).toBe("1536x1024");
  });
});

describe("a keyframe is made at its clip's ratio", () => {
  const geminiRatios = () =>
    net.requests
      .filter((r) => r.host === "generativelanguage.googleapis.com")
      .map((r) => (r.body as { generationConfig?: { imageConfig?: { aspectRatio?: string } } }).generationConfig?.imageConfig?.aspectRatio);

  it("a 16:9 project asks Gemini for a 16:9 keyframe, not the 3:2 of the OpenAI size", async () => {
    project("16:9", "gemini");
    const report = await build();
    expect(report.success).toBe(true);
    expect(geminiRatios()).toEqual(["16:9"]);
    expect(clipRequests().map((r) => (r.body as { aspect_ratio?: string }).aspect_ratio)).toEqual(["16:9"]);
  });

  it("a 9:16 project asks Gemini for a 9:16 keyframe", async () => {
    project("9:16", "gemini");
    await build();
    expect(geminiRatios()).toEqual(["9:16"]);
  });

  it("keeps a keyframe made at the size's ratio, and its clip, unpaid", async () => {
    project("16:9", "gemini");
    await build();
    // What an earlier build wrote: the keyframe keyed by the 3:2 ratio of 1536x1024.
    const metadata = readAssetMetadata(projectDir, "keyframe", "pond")!;
    const legacy = keyframeCacheDescriptor({
      beatId: "pond",
      cue: "A paper boat on a still pond",
      provider: "gemini",
      quality: "hd",
      size: "1536x1024",
      ratio: imageRatioForSize("1536x1024"),
      characters: [],
    });
    await writeAssetMetadata({ ...metadata, projectDir, kind: "keyframe", beatId: "pond", cacheKey: legacy.key, canonicalPath: metadata.canonicalPath });

    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(plan.beats[0].assets.keyframe).toMatchObject({ willGenerate: false });
    expect(plan.beats[0].assets.video).toMatchObject({ willGenerate: false });
    const report = await build();
    expect(report.beats[0]).toMatchObject({ keyframeStatus: "cached", videoStatus: "cached" });
    expect([geminiRatios().length, clipRequests().length]).toEqual([1, 1]);
  });
});

describe("a keyframe clip follows its keyframe's bytes", () => {
  it("a new keyframe in the slot, same prompt, regenerates the clip", async () => {
    project("16:9");
    await build();
    expect(clipRequests()).toHaveLength(1);
    // A still made outside the build for this beat, then promoted into its keyframe slot.
    const still = await executeImageGenerate({
      prompt: "A paper boat on a still pond",
      provider: "openai",
      size: "1536x1024",
      output: join(projectDir, "stills", "pond-alt.png"),
      take: { via: "cli", command: "generate image", cwd: projectDir, beatId: "pond", asset: "keyframe" },
    });
    expect(still.takeId).toBeDefined();
    const promoted = await executeTakePromote({ takeId: still.takeId!, cwd: projectDir });
    expect(promoted.success).toBe(true);

    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(plan.beats[0].assets.video).toMatchObject({ willGenerate: true, reason: "canonical-stale" });
    const report = await build();

    expect(report.success).toBe(true);
    expect(clipRequests()).toHaveLength(2);
    expect(report.beats[0]).toMatchObject({ videoStatus: "generated" });
  });

  it("putting back a keyframe a clip was made from restores that clip, unpaid", async () => {
    project("16:9");
    await build();
    await build(true);
    expect(clipRequests()).toHaveLength(2);
    const keyframes = (await listTakes(projectTakeStore(projectDir)))
      .filter((take) => take.origin.asset === "keyframe")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    expect(keyframes).toHaveLength(2);

    const promoted = await executeTakePromote({ takeId: keyframes[0].id, cwd: projectDir });
    expect(promoted.success).toBe(true);
    const report = await build();

    expect(clipRequests()).toHaveLength(2);
    expect(report.beats[0]).toMatchObject({ keyframeStatus: "cached", videoStatus: "cached" });
  });

  it("plans the clip again when its keyframe will be made again", async () => {
    project("16:9");
    await build();
    writeFileSync(
      join(projectDir, "STORYBOARD.md"),
      readFileSync(join(projectDir, "STORYBOARD.md"), "utf-8").replace("A paper boat on a still pond", "A paper boat at dusk")
    );
    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(plan.beats[0].assets.keyframe?.willGenerate).toBe(true);
    expect(plan.beats[0].assets.video).toMatchObject({ willGenerate: true });
    expect(plan.beats[0].assets.video?.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("an unchanged keyframe keeps its clip", async () => {
    project("16:9");
    await build();
    await build();
    expect(clipRequests()).toHaveLength(1);
  });

  it("keeps a clip built before clips were tied to keyframe bytes", async () => {
    project("16:9");
    await build();
    // What an earlier build wrote: the clip keyed by the keyframe prompt alone.
    const metadata = readAssetMetadata(projectDir, "video", "pond")!;
    const legacy = videoCacheDescriptor({
      beatId: "pond",
      cue: "The boat drifts",
      provider: "grok",
      duration: 5,
      keyframe: "A paper boat on a still pond",
    });
    await writeAssetMetadata({ ...metadata, projectDir, kind: "video", beatId: "pond", cacheKey: legacy.key, canonicalPath: metadata.canonicalPath });
    expect(readAssetMetadata(projectDir, "video", "pond")?.cacheKey).toBe(legacy.key);

    await build();
    expect(clipRequests()).toHaveLength(1);
    expect(readFileSync(join(projectDir, "assets", "video-pond.mp4")).length).toBeGreaterThan(0);
  });
});

describe("--force with a list remakes only those assets", () => {
  const stills = () => net.requests.filter((r) => r.method === "POST" && r.host === "api.openai.com");
  const keyframeBytes = () => readFileSync(join(projectDir, "assets", "keyframe-pond.png"));

  it("force video makes a new take of the clip from the keyframe already in the slot", async () => {
    project("16:9");
    await executeSceneBuild({ projectDir, stage: "assets" });
    const before = keyframeBytes();
    expect([stills().length, clipRequests().length]).toEqual([1, 1]);

    const plan = await createBuildPlan({ projectDir, stage: "assets", force: ["video"] });
    expect(plan.beats[0].assets.keyframe?.willGenerate).toBe(false);
    expect(plan.beats[0].assets.video).toMatchObject({ willGenerate: true, reason: "force" });

    const report = await executeSceneBuild({ projectDir, stage: "assets", force: ["video"] });
    expect(report.beats[0]).toMatchObject({ keyframeStatus: "cached", videoStatus: "generated" });
    expect([stills().length, clipRequests().length]).toEqual([1, 2]);
    expect(keyframeBytes()).toEqual(before);
    const videoTakes = (await listTakes(projectTakeStore(projectDir))).filter((take) => take.origin.asset === "video");
    expect(videoTakes).toHaveLength(2);
  });

  it("bare force still remakes everything", async () => {
    project("16:9");
    await executeSceneBuild({ projectDir, stage: "assets" });
    await executeSceneBuild({ projectDir, stage: "assets", force: true });
    expect([stills().length, clipRequests().length]).toEqual([2, 2]);
  });
});
