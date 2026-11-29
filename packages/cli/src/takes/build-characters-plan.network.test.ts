/**
 * The plan and the build agree on beats with characters, over the real
 * plan, build, and provider paths (only `fetch` is faked).
 *
 * The contract: right after a build, the plan of a project whose beats use
 * a character sheet says every still and clip is up to date and prices
 * nothing, for keyframe beats and for reference-to-video beats alike.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { createBuildPlan } from "../commands/_shared/build-plan.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";

let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "RUNWAY_API_SECRET", "ELEVENLABS_API_KEY"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai", OPENAI_API_KEY: "test-openai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-characters-plan-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    "---\nproject: boat\nproviders:\n  video: grok\ncharacters:\n  boat: \"a small paper boat with a red stripe\"\n---\n\n" +
      "## Beat pond - Pond\n\n```yaml\nduration: 5\ncharacters: [boat]\nkeyframe: The boat on a still pond\nvideo: The boat drifts\n```\n\n" +
      "## Beat sea - Sea\n\n```yaml\nduration: 5\ncharacters: [boat]\nvideo: The boat far out at sea\n```\n"
  );
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

describe("a project with a character sheet", () => {
  it("plans nothing to make right after a build", async () => {
    const built = await executeSceneBuild({ projectDir, stage: "assets" });
    expect(built.success).toBe(true);

    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    const stale = plan.beats.flatMap((beat) =>
      Object.values(beat.assets)
        .filter((asset) => asset?.willGenerate)
        .map((asset) => `${beat.id}:${asset!.kind}:${asset!.reason}`)
    );
    expect(stale).toEqual([]);
    expect(plan.estimatedCostUsd).toBe(0);
  });
});
