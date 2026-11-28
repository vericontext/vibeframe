/**
 * A build that comes back while its video jobs are still running, over the
 * real build, job record, provider, and take paths (only `fetch` is faked).
 *
 * The contract: a clip whose job is still running at the provider is not
 * paid for again. A rebuild polls that job instead: still running, the beat
 * stays pending on the same job; finished, the clip lands in its slot and
 * its take is settled with what the provider billed. A job that failed does
 * not block a new submission.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_GROK_TICKS, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";
import { listJobRecords } from "../commands/_shared/status-jobs.js";
import { listTakes, projectTakeStore } from "./take.js";

const GROK_USD = FAKE_GROK_TICKS * 1e-10;

let projectDir: string;
let net: FakeProviderNetwork;
let grokStatus: "pending" | "done" | "failed";
const savedEnv = { ...process.env };

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-build-jobs-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    "---\nproject: jobs\nproviders:\n  video: grok\n---\n\n## Beat pond - Pond\n\n```yaml\nduration: 5\nvideo: A paper boat drifts\n```\n",
  );
  grokStatus = "pending";
  net = createFakeProviderNetwork();
  net.on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, () =>
    grokStatus === "done"
      ? jsonResponse({
          status: "done",
          model: "grok-imagine-video-1.5",
          video: { url: "https://fake.media/grok.mp4", duration: 5 },
          usage: { cost_in_usd_ticks: FAKE_GROK_TICKS },
        })
      : grokStatus === "failed"
        ? jsonResponse({ status: "failed", error: { code: "internal", message: "Generation failed" } })
        : jsonResponse({ status: "pending", progress: 40 }),
  );
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

const submissions = () => net.requests.filter((r) => r.method === "POST" && r.host === "api.x.ai").length;
const build = () => executeSceneBuild({ projectDir, stage: "assets", videoWaitMs: 0 });
const slot = () => join(projectDir, "assets", "video-pond.mp4");

describe("a rebuild while a video job is still running", () => {
  it("polls the running job instead of paying for the clip again", async () => {
    const first = await build();
    expect(first.stageReports?.assets.status).toBe("pending-jobs");
    expect(submissions()).toBe(1);
    const [job] = await listJobRecords(projectDir);

    const second = await build();
    expect(submissions()).toBe(1);
    expect(second.stageReports?.assets.status).toBe("pending-jobs");
    expect(second.beats.find((b) => b.beatId === "pond")).toMatchObject({ videoStatus: "pending", videoJobId: job.id });
    expect(await listJobRecords(projectDir)).toHaveLength(1);
  });

  it("lands the clip and settles its take once the job has finished", async () => {
    await build();
    grokStatus = "done";

    const second = await build();
    expect(submissions()).toBe(1);
    expect(second.stageReports?.assets.status).toBe("done");
    expect(existsSync(slot())).toBe(true);
    const [take] = await listTakes(projectTakeStore(projectDir));
    expect(take).toMatchObject({ status: "completed", cost: { basis: "reported" } });
    expect(take.cost.usd).toBeCloseTo(GROK_USD, 6);
  });

  it("submits again when the earlier job failed", async () => {
    await build();
    grokStatus = "failed";
    await build();
    expect(submissions()).toBe(2);
  });
});
