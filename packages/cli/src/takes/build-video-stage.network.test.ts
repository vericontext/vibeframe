/**
 * How a build runs many clips, over the real build, job, provider, and take
 * paths (only `fetch` is faked).
 *
 * The contract: clips run in their own pool, `--video-concurrency` wide
 * (default 4), so a clip waits only for its own beat's keyframe, not for
 * other beats' narration or images. With `--video-wait 0` a build submits
 * every clip and returns at once; building again collects the finished
 * clips without paying again.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_GROK_TICKS, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { projectConfigJson } from "../commands/_shared/project-config.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";

const BEATS = 8;

let projectDir: string;
let net: FakeProviderNetwork;
let grokDone = false;
let active = 0;
let maxActive = 0;
let requests = 0;
const savedEnv = { ...process.env };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-video-stage-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  writeFileSync(join(projectDir, "vibe.config.json"), projectConfigJson({ name: "stage", aspect: "16:9" }));
  const beats = Array.from(
    { length: BEATS },
    (_, i) => `## Beat b${i + 1} - Shot\n\n\`\`\`yaml\nduration: 5\nvideo: "Shot ${i + 1} of a paper boat"\n\`\`\`\n`
  );
  writeFileSync(join(projectDir, "STORYBOARD.md"), `---\nproject: stage\nproviders:\n  video: grok\n---\n\n${beats.join("\n")}`);
  grokDone = false;
  active = 0;
  maxActive = 0;
  requests = 0;
  net = createFakeProviderNetwork();
  // A submission that takes a moment, so overlapping ones are counted.
  net.on("POST", "api.x.ai", /^\/v1\/videos\/generations$/, async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(25);
    active -= 1;
    return jsonResponse({ request_id: `grok-${++requests}` });
  });
  net.on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, () =>
    grokDone
      ? jsonResponse({
          status: "done",
          model: "grok-imagine-video-1.5",
          video: { url: "https://fake.media/grok.mp4", duration: 5 },
          usage: { cost_in_usd_ticks: FAKE_GROK_TICKS },
        })
      : jsonResponse({ status: "pending", progress: 10 })
  );
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

describe("the video pool", () => {
  it("runs at most --video-concurrency submissions at once", async () => {
    const report = await executeSceneBuild({ projectDir, stage: "assets", videoConcurrency: 2, videoWaitMs: 0 });
    expect(report.stageReports?.assets.status).toBe("pending-jobs");
    expect(requests).toBe(BEATS);
    expect(maxActive).toBe(2);
  });

  it("defaults to four at once", async () => {
    await executeSceneBuild({ projectDir, stage: "assets", videoWaitMs: 0 });
    expect(maxActive).toBe(4);
  });

  it("takes its width from build.video.concurrency", async () => {
    const config = JSON.parse(projectConfigJson({ name: "stage", aspect: "16:9" })) as { build: Record<string, unknown> };
    config.build.video = { concurrency: 3 };
    writeFileSync(join(projectDir, "vibe.config.json"), JSON.stringify(config));
    await executeSceneBuild({ projectDir, stage: "assets", videoWaitMs: 0 });
    expect(maxActive).toBe(3);
  });

  it("refuses a width that is not a positive whole number", async () => {
    const report = await executeSceneBuild({ projectDir, stage: "assets", videoConcurrency: 0 });
    expect(report).toMatchObject({ success: false });
    expect(report.error).toMatch(/video concurrency/i);
    expect(requests).toBe(0);
  });
});

describe("submit now, collect later", () => {
  it("a zero wait submits every clip; the next build collects them unpaid", async () => {
    const first = await executeSceneBuild({ projectDir, stage: "assets", videoWaitMs: 0 });
    expect(first.stageReports?.assets.status).toBe("pending-jobs");
    expect(first.jobs ?? []).toHaveLength(BEATS);
    expect(requests).toBe(BEATS);

    grokDone = true;
    const second = await executeSceneBuild({ projectDir, stage: "assets", videoWaitMs: 0 });
    expect(second.stageReports?.assets.status).toBe("done");
    expect(requests).toBe(BEATS);
    for (let i = 1; i <= BEATS; i++) expect(existsSync(join(projectDir, "assets", `video-b${i}.mp4`))).toBe(true);
  });
});
