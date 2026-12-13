/**
 * The cost cap over a real build: plan, budget, provider, and take paths
 * (only `fetch` is faked).
 *
 * The contract: the cap is `--max-cost`, else the project's
 * `build.maxCostUsd`. The plan is refused when its estimate is over it. A
 * running build reserves each paid call's estimate, settles it at what the
 * provider billed, and stops submitting once the next call would cross the
 * cap, naming what it did not make.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_GROK_TICKS, createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { createBuildPlan } from "../commands/_shared/build-plan.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";
import { projectConfigJson } from "../commands/_shared/project-config.js";
import { listTakes, projectTakeStore } from "./take.js";

const GROK_USD = FAKE_GROK_TICKS * 1e-10;

let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

/** `count` beats, each one 5 s Grok clip and nothing else. */
function storyboard(count: number): string {
  const beats = Array.from(
    { length: count },
    (_, i) => `## Beat b${i + 1} - Shot ${i + 1}\n\n\`\`\`yaml\nduration: 5\nvideo: "Shot ${i + 1} of a paper boat"\n\`\`\`\n`
  );
  return `---\nproject: budget\nproviders:\n  video: grok\n---\n\n${beats.join("\n")}`;
}

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-build-budget-"));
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

const submissions = () => net.requests.filter((r) => r.method === "POST" && r.host === "api.x.ai").length;

function setConfigCap(usd: number): void {
  const config = JSON.parse(projectConfigJson({ name: "budget", aspect: "16:9" })) as { build: Record<string, unknown> };
  config.build.maxCostUsd = usd;
  writeFileSync(join(projectDir, "vibe.config.json"), JSON.stringify(config, null, 2));
}

describe("the cost cap comes from --max-cost or the project config", () => {
  it("refuses before any spend when the estimate is over build.maxCostUsd", async () => {
    writeFileSync(join(projectDir, "STORYBOARD.md"), storyboard(1));
    setConfigCap(0.5);
    const report = await executeSceneBuild({ projectDir, stage: "assets" });
    expect(report).toMatchObject({ success: false, code: "COST_CAP_EXCEEDED" });
    expect(report.error).toBe("Estimated cost $0.71 exceeds build.maxCostUsd (vibe.config.json) $0.50.");
    expect(submissions()).toBe(0);
  });

  it("lets --max-cost override the project's cap", async () => {
    writeFileSync(join(projectDir, "STORYBOARD.md"), storyboard(1));
    setConfigCap(0.5);
    const report = await executeSceneBuild({ projectDir, stage: "assets", maxCostUsd: 1 });
    expect(report.success).toBe(true);
    expect(submissions()).toBe(1);
  });
});

describe("a running build stops at the cap", () => {
  it("does not submit the clip that billed overruns would push past the cap", async () => {
    // Five beats, four at a time: the fifth starts only after a clip came back
    // billed at more than its estimate, so it no longer fits under a cap set
    // to the plan's own estimate.
    writeFileSync(join(projectDir, "STORYBOARD.md"), storyboard(5));
    const plan = await createBuildPlan({ projectDir, stage: "assets" });
    expect(plan.estimatedCostUsd).toBeCloseTo(5 * 0.71, 6);
    expect(GROK_USD).toBeGreaterThan(0.71);

    const report = await executeSceneBuild({ projectDir, stage: "assets", maxCostUsd: plan.estimatedCostUsd });

    expect(report).toMatchObject({ success: false, code: "COST_CAP_EXCEEDED" });
    expect(report.error).toMatch(/^Stopped at the \$3\.55 cost cap: 1 paid call not made \(first: video for beat "b\d"/);
    expect(submissions()).toBe(4);
    const refused = report.beats.filter((beat) => beat.videoStatus === "failed");
    expect(refused).toHaveLength(1);
    expect(refused[0].videoError).toMatch(/Not generated: video would take this build past \$3\.55 cost cap/);
    // What was spent is what the four takes recorded, and it stays under the cap.
    const spent = (await listTakes(projectTakeStore(projectDir))).reduce((sum, take) => sum + take.cost.usd, 0);
    expect(spent).toBeCloseTo(4 * GROK_USD, 6);
    expect(report.costUsd).toBeCloseTo(spent, 6);
    expect(report.retryWith?.some((cmd) => cmd.includes("--max-cost"))).toBe(true);
    expect(readFileSync(join(projectDir, "STORYBOARD.md"), "utf-8")).toContain("Beat b5");
  });
});
