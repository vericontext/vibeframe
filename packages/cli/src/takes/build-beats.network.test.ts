/**
 * Building some of a storyboard's beats, over the real plan, build, and
 * provider paths (only `fetch` is faked).
 *
 * The contract: `--beat` names beats by id and by `first..last` range; the
 * plan prices exactly those beats, the build pays for exactly those clips,
 * and the build report still lists every beat.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { createBuildPlan } from "../commands/_shared/build-plan.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";
import { getComposePrompts } from "../commands/_shared/compose-prompts.js";

let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-build-beats-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  const beats = ["b1", "b2", "b3", "b4"].map(
    (id) => `## Beat ${id} - Shot\n\n\`\`\`yaml\nduration: 5\nvideo: "Shot ${id} of a paper boat"\n\`\`\`\n`
  );
  writeFileSync(join(projectDir, "STORYBOARD.md"), `---\nproject: beats\nproviders:\n  video: grok\n---\n\n${beats.join("\n")}`);
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

const clipPrompts = () =>
  net.requests
    .filter((r) => r.method === "POST" && r.host === "api.x.ai")
    .map((r) => (r.body as { prompt?: string }).prompt);

describe("--beat names several beats", () => {
  it("plans, builds, and pays for just those beats, keeping the full report", async () => {
    const plan = await createBuildPlan({ projectDir, stage: "assets", beat: "b1,b3..b4" });
    expect(plan.beats.map((beat) => beat.id)).toEqual(["b1", "b3", "b4"]);
    expect(plan.estimatedCostUsd).toBeCloseTo(3 * 0.71, 6);

    const report = await executeSceneBuild({ projectDir, stage: "assets", beatId: "b1,b3..b4" });
    expect(report.success).toBe(true);
    expect(clipPrompts().sort()).toEqual(["Shot b1 of a paper boat", "Shot b3 of a paper boat", "Shot b4 of a paper boat"]);
    expect(report.beats.map((beat) => beat.beatId)).toEqual(["b1", "b3", "b4"]);

    const written = JSON.parse(readFileSync(join(projectDir, "build-report.json"), "utf-8")) as { beats: Array<{ id: string }> };
    expect(written.beats.map((beat) => beat.id)).toEqual(["b1", "b2", "b3", "b4"]);
  });

  it("selects the same beats for compose prompts", async () => {
    const prompts = await getComposePrompts({ projectDir, beatId: "b2..b3" });
    expect(prompts.beats.map((beat) => beat.id)).toEqual(["b2", "b3"]);
  });

  it("refuses an unknown beat before any spend", async () => {
    const report = await executeSceneBuild({ projectDir, stage: "assets", beatId: "b1,nope" });
    expect(report).toMatchObject({ success: false, error: 'Beat "nope" not found. Available: b1, b2, b3, b4' });
    expect(clipPrompts()).toEqual([]);
  });
});
