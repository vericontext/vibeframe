/**
 * `vibe take sheet` over real takes made by a build (only `fetch` is faked;
 * the clips are real video files).
 *
 * The contract: one row per completed video take, beats in storyboard
 * order and each beat's takes oldest first; three frames a row; the result
 * names every row, marks the take in the slot, and blanks a take whose
 * media is gone; `beat` narrows it; CLI --json and MCP agree.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_GROK_TICKS, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { __setFfmpegToolsForTests } from "../commands/_shared/ffmpeg-gate.js";
import { executeSceneBuild } from "../commands/_shared/scene-build.js";
import { takeCommand } from "../commands/take.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";
import { executeTakeSheet, type TakeSheetResult } from "./sheet.js";
import { listTakes, projectTakeStore, takeMediaPath } from "./take.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

let clipsDir: string;
const clips: Buffer[] = [];
let served = 0;
let projectDir: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeAll(() => {
  if (!hasFfmpeg) return;
  clipsDir = mkdtempSync(join(tmpdir(), "vibe-sheet-src-"));
  for (const [i, source] of ["testsrc2=", "smptebars=", "rgbtestsrc="].entries()) {
    const path = join(clipsDir, `${i}.mp4`);
    const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `${source}s=320x180:r=24:d=3`, "-pix_fmt", "yuv420p", path]);
    if (made.status !== 0) throw new Error(made.stderr.toString());
    clips.push(readFileSync(path));
  }
});
afterAll(() => {
  if (clipsDir) rmSync(clipsDir, { recursive: true, force: true });
});

beforeEach(() => {
  __setFfmpegToolsForTests(true);
  for (const key of ["FAL_API_KEY", "KLING_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "RUNWAY_API_SECRET"]) delete process.env[key];
  Object.assign(process.env, { XAI_API_KEY: "test-xai" });
  delete process.env.VIBE_TAKES;
  delete process.env.VIBE_JSON_OUTPUT;
  projectDir = mkdtempSync(join(tmpdir(), "vibe-sheet-"));
  mkdirSync(join(projectDir, "compositions"), { recursive: true });
  writeFileSync(join(projectDir, "DESIGN.md"), "# Design\n");
  writeFileSync(
    join(projectDir, "STORYBOARD.md"),
    "---\nproject: sheet\nproviders:\n  video: grok\n---\n\n" +
      "## Beat open - Open\n\n```yaml\nduration: 3\nvideo: open shot\n```\n\n" +
      "## Beat close - Close\n\n```yaml\nduration: 3\nvideo: close shot\n```\n"
  );
  served = 0;
  net = createFakeProviderNetwork();
  // Every clip the provider renders is a different real video.
  net.on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, () =>
    jsonResponse({
      status: "done",
      model: "grok-imagine-video-1.5",
      video: { url: `https://fake.media/clip-${served++ % clips.length}.mp4`, duration: 3 },
      usage: { cost_in_usd_ticks: FAKE_GROK_TICKS },
    })
  );
  net.on("GET", "fake.media", /^\/clip-\d\.mp4$/, (req) => new Response(new Uint8Array(clips[Number(req.path.slice(6, 7))])));
  net.install();
});

afterEach(() => {
  net.uninstall();
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  rmSync(projectDir, { recursive: true, force: true });
});

/** Two beats built, then `open` remade: three takes, the newer `open` in the slot. */
async function threeTakes(): Promise<void> {
  await executeSceneBuild({ projectDir, stage: "assets" });
  await executeSceneBuild({ projectDir, stage: "assets", force: true, beatId: "open" });
}

const pngSize = (path: string) => {
  const png = readFileSync(path);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
};

// Each test renders a contact sheet with FFmpeg: about a second on a laptop, past the default 5 s on a shared CI runner.
describe.skipIf(!hasFfmpeg)("take sheet", { timeout: 30_000 }, () => {
  it("lays out one row per take, beats in order, and marks the one in the slot", async () => {
    await threeTakes();
    const sheet = (await executeTakeSheet({ cwd: projectDir })) as TakeSheetResult;

    expect(sheet.takes).toBe(3);
    expect(sheet.pages).toHaveLength(1);
    const [page] = sheet.pages;
    expect(page.path).toBe(join(projectDir, ".vibeframe", "sheets", "takes.png"));
    expect(page.rows.map((row) => [row.row, row.beatId, row.inSlot])).toEqual([
      [1, "open", false],
      [2, "open", true],
      [3, "close", true],
    ]);
    expect(page.rows[0]).toMatchObject({ provider: "grok", costUsd: FAKE_GROK_TICKS * 1e-10 });
    expect(page.rows[0].frameAtSec).toHaveLength(3);
    expect(pngSize(page.path)).toEqual({ width: 3 * sheet.cell.width, height: 3 * sheet.cell.height });
  });

  it("narrows to the beats asked for, and blanks a take whose media is gone", async () => {
    await threeTakes();
    const [oldest] = (await listTakes(projectTakeStore(projectDir)))
      .filter((take) => take.origin.beatId === "open")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const copy = takeMediaPath(projectDir, oldest.outputs[0]);
    if (existsSync(copy)) unlinkSync(copy);
    // The slot file now holds the newer take's bytes, so nothing of the oldest remains.

    const sheet = (await executeTakeSheet({ cwd: projectDir, beat: "open", output: "picks/open.png" })) as TakeSheetResult;
    expect(sheet.pages[0].path).toBe(join(projectDir, "picks", "open.png"));
    expect(sheet.pages[0].rows.map((row) => [row.takeId === oldest.id, row.missing ?? false])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(pngSize(sheet.pages[0].path).height).toBe(2 * sheet.cell.height);
  });

  it("refuses an unknown beat and reports no takes as an empty sheet", async () => {
    expect((await executeTakeSheet({ cwd: projectDir, beat: "nope" })).success).toBe(false);
    // The sheet is written only as a .png inside the project.
    for (const output of ["../outside.png", "/tmp/elsewhere.png", "picks/sheet.jpg", "."]) {
      expect((await executeTakeSheet({ cwd: projectDir, output })).success, output).toBe(false);
    }
    expect(await executeTakeSheet({ cwd: projectDir })).toMatchObject({ success: true, pages: [], takes: 0 });
  });

  it("CLI --json and MCP take_sheet agree", async () => {
    await threeTakes();
    process.env.VIBE_JSON_OUTPUT = "1";
    const stdout: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => void stdout.push(parts.map(String).join(" ")));
    await takeCommand.parseAsync(["sheet", "--project", projectDir, "--beat", "close"], { from: "user" });
    const cli = JSON.parse(stdout.find((line) => line.trimStart().startsWith("{"))!) as { command: string; data: TakeSheetResult };
    expect(cli.command).toBe("take sheet");

    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    const dispatch = buildMcpDispatcher(manifest);
    const mcp = JSON.parse((await dispatch("take_sheet", { beat: "close" })).content[0].text) as TakeSheetResult;
    expect(mcp.pages.map((page) => page.rows.map((row) => row.takeId))).toEqual(cli.data.pages.map((page) => page.rows.map((row) => row.takeId)));
  });
});
