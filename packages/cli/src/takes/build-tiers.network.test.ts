/**
 * Drafting a film cheap and finishing the chosen shots, over the real plan,
 * build, cache, provider, and take paths (only `fetch` is faked).
 *
 * The contract: a video tier in vibe.config.json sets the provider, model,
 * and resolution a build clip is made with; `--tier final --beat ...`
 * remakes just those clips at the final settings and prices them the same;
 * going back to the draft costs nothing because each clip is cached under
 * its own settings. Clips made before tiers keep their cache key. A model
 * or resolution the provider does not offer, or an unset tier, is refused
 * before any request.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { createBuildPlan } from "../commands/_shared/build-plan.js";
import { projectConfigJson } from "../commands/_shared/project-config.js";
import { executeSceneBuild, type SceneBuildOptions } from "../commands/_shared/scene-build.js";

let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

const TIERS = {
  tier: "draft",
  draft: { provider: "grok", model: "lite", resolution: "480p" },
  final: { provider: "grok", model: "1.5", resolution: "720p" },
};

function project(opts: { tiers?: boolean; extraCue?: string } = {}): void {
  const config = JSON.parse(projectConfigJson({ name: "tiers", aspect: "16:9" })) as { build: Record<string, unknown> };
  if (opts.tiers !== false) config.build.video = TIERS;
  writeFileSync(join(projectDir, "vibe.config.json"), JSON.stringify(config, null, 2));
  const beat = (id: string, extra = "") =>
    `## Beat ${id} - Shot\n\n\`\`\`yaml\nduration: 5\nvideo: "Shot ${id} of a paper boat"\n${extra}\`\`\`\n`;
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    `---\nproject: tiers\nproviders:\n  video: seedance\n---\n\n${beat("b1")}\n${beat("b2", opts.extraCue ?? "")}`
  );
}

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai", RUNWAY_API_SECRET: "test-runway" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-build-tiers-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

type ClipRequest = { prompt?: string; model?: string; resolution?: string };
const grokClips = () =>
  net.requests.filter((r) => r.method === "POST" && r.host === "api.x.ai").map((r) => r.body as ClipRequest);
const build = (opts: Partial<SceneBuildOptions> = {}) => executeSceneBuild({ projectDir, stage: "assets", ...opts });
const issues = (report: Awaited<ReturnType<typeof build>>) =>
  (report.validation?.issues ?? []).map((issue) => issue.message).join("\n");

describe("video tiers", () => {
  it("drafts every clip at the draft tier, priced at its rate", async () => {
    project();
    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(plan.estimatedCostUsd).toBeCloseTo(2 * 5 * 0.02, 6);

    const report = await build();
    expect(report.success).toBe(true);
    expect(grokClips()).toEqual([
      expect.objectContaining({ model: "grok-imagine-video-1.5-lite", resolution: "480p" }),
      expect.objectContaining({ model: "grok-imagine-video-1.5-lite", resolution: "480p" }),
    ]);
  });

  it("remakes the chosen beats at the final tier, and going back to the draft is free", async () => {
    project();
    await build();
    expect(grokClips()).toHaveLength(2);

    const finalPlan = await createBuildPlan({ projectDir, stage: "assets", videoTier: "final", beat: "b1" });
    expect(finalPlan.estimatedCostUsd).toBeCloseTo(5 * 0.14, 6);
    const final = await build({ videoTier: "final", beatId: "b1" });
    expect(final.success).toBe(true);
    expect(grokClips().slice(2)).toEqual([
      expect.objectContaining({ prompt: "Shot b1 of a paper boat", model: "grok-imagine-video-1.5", resolution: "720p" }),
    ]);

    // Every beat back at the draft tier: b1's draft clip comes from the cache.
    const draftPlan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(draftPlan.estimatedCostUsd).toBe(0);
    const back = await build();
    expect(back.success).toBe(true);
    expect(grokClips()).toHaveLength(3);
    expect(back.beats.map((beat) => beat.videoStatus)).toEqual(["cached", "cached"]);
  });

  it("a beat pinned to another provider keeps that provider's defaults", async () => {
    project({ extraCue: "provider: runway\n" });
    const report = await build();
    expect(report.success).toBe(true);
    expect(grokClips()).toHaveLength(1);
    const runway = net.requests.find((r) => r.method === "POST" && r.host === "api.dev.runwayml.com");
    expect(runway?.body).toMatchObject({ model: "gen4.5" });
  });

  it("a beat's videoModel and resolution cues win over the tier", async () => {
    project({ extraCue: "videoModel: \"1.5\"\nresolution: 720p\n" });
    await build();
    const clip = (id: string) => grokClips().find((body) => body.prompt === `Shot ${id} of a paper boat`);
    expect(clip("b1")).toMatchObject({ model: "grok-imagine-video-1.5-lite", resolution: "480p" });
    expect(clip("b2")).toMatchObject({ model: "grok-imagine-video-1.5", resolution: "720p" });
  });
});

describe("clips made before tiers", () => {
  it("keep their cache key when the provider's defaults are named", async () => {
    project({ tiers: false });
    await build({ videoProvider: "grok" });
    expect(grokClips()).toHaveLength(2);
    await build({ videoProvider: "grok", videoModel: "1.5" });
    expect(grokClips()).toHaveLength(2);
  });
});

describe("settings a provider does not offer are refused before any request", () => {
  it.each([
    [{ videoModel: "nope" }, /"nope" is not a grok video model/],
    [{ videoResolution: "1080p" }, /renders 480p or 720p, not 1080p/],
    [{ videoTier: "final", videoProvider: "runway" as const, videoResolution: "720p" }, /takes no resolution setting/],
  ])("%o", async (flags, message) => {
    project();
    const report = await build(flags);
    expect(report.success).toBe(false);
    expect(issues(report)).toMatch(message);
    expect(net.requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("an unset tier", async () => {
    project({ tiers: false });
    const report = await build({ videoTier: "final" });
    expect(report.success).toBe(false);
    expect(issues(report)).toMatch(/Video tier "final" is not set: add build\.video\.final/);
    expect(net.requests.filter((r) => r.method === "POST")).toEqual([]);
  });
});

describe("a refusal at the cost cap", () => {
  it("suggests retries that build the same beats at the same tier", async () => {
    project();
    const report = await build({ videoTier: "final", beatId: "b2", maxCostUsd: 0.1 });
    expect(report).toMatchObject({ success: false, code: "COST_CAP_EXCEEDED" });
    const raise = report.retryWith?.find((cmd) => cmd.includes("--max-cost"));
    expect(raise).toBe(`vibe build ${projectDir} --stage assets --beat b2 --tier final --max-cost 0.7 --json`);
    // There are no backdrops to skip, so skipping them is not offered.
    expect(report.retryWith?.some((cmd) => cmd.includes("--skip-backdrop"))).toBe(false);
  });
});
