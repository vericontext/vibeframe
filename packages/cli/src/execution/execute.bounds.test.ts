/**
 * File-access bounds of the execute path, from the security review of M1:
 * outputs may not escape the working directory, MCP callers may not touch
 * anything outside their workspace (symlinks included), an input is judged
 * by its magic bytes, FFmpeg cannot be steered into a playlist demuxer, and
 * no operation replaces an existing file.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { ExecutionContext, ExecutionResult } from "./contract.js";
import { executeOperation } from "./execute.js";
import { SAFE_INPUT_ARGS } from "./local-media.js";
import { renderMockPng } from "./mock-image.js";

let root: string;
let cwd: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-exec-bounds-"));
  cwd = join(root, "ws");
  outside = join(root, "outside");
  mkdirSync(cwd);
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const cli = (operation: string, params: Record<string, unknown>) => executeOperation({ operation, params }, { cwd, via: "cli" });
const mcp = (operation: string, params: Record<string, unknown>) => executeOperation({ operation, params }, { cwd, via: "mcp" } satisfies ExecutionContext);

function refusal(result: ExecutionResult): string {
  if (result.ok) throw new Error(`expected a refusal, got a ${result.receipt.status} receipt`);
  expect(result.failure.code).toBe("USAGE_ERROR");
  return result.failure.error;
}

const mockImage = (output: string) => ({ provider: "mock", prompt: "bounds", width: 32, height: 32, output });

describe("output paths", () => {
  it("refuses a relative output that climbs out of the working directory, for CLI and MCP", async () => {
    expect(refusal(await cli("image.generate", mockImage("../escaped.png")))).toMatch(/escapes the working directory/);
    expect(refusal(await mcp("image.generate", mockImage("../escaped.png")))).toMatch(/outside the workspace/);
    expect(existsSync(join(root, "escaped.png"))).toBe(false);
  });

  it("lets a CLI caller name an absolute output but keeps an MCP caller inside its workspace", async () => {
    const target = join(outside, "abs.png");
    expect(refusal(await mcp("image.generate", mockImage(target)))).toMatch(/outside the workspace/);
    expect(existsSync(target)).toBe(false);
    const result = await cli("image.generate", mockImage(target));
    expect(result.ok && result.receipt.status).toBe("completed");
    expect(existsSync(target)).toBe(true);
  });

  it("refuses an MCP output reached through a symlinked directory or a dangling symlink", async () => {
    symlinkSync(outside, join(cwd, "linked"));
    expect(refusal(await mcp("image.generate", mockImage("linked/x.png")))).toMatch(/outside the workspace/);
    symlinkSync(join(outside, "not-yet.png"), join(cwd, "dangling.png"));
    expect(refusal(await mcp("image.generate", mockImage("dangling.png")))).toMatch(/outside the workspace/);
    expect(existsSync(join(outside, "x.png"))).toBe(false);
    expect(existsSync(join(outside, "not-yet.png"))).toBe(false);
  });

  it("accepts an MCP output inside the workspace, a file name starting with two dots included", async () => {
    const result = await mcp("image.generate", mockImage("..inside.png"));
    expect(result.ok && result.receipt.status).toBe("completed");
    expect(existsSync(join(cwd, "..inside.png"))).toBe(true);
  });

  it("refuses control characters in any string parameter", async () => {
    expect(refusal(await cli("image.generate", mockImage("a\u0007.png")))).toMatch(/control characters/);
    expect(refusal(await cli("image.generate", { ...mockImage("ok.png"), prompt: "bell\u0007" }))).toMatch(/control characters/);
  });

  it("still allows a newline in a prompt", async () => {
    const result = await cli("image.generate", { ...mockImage("multi.png"), prompt: "line one\nline two" });
    expect(result.ok && result.receipt.status).toBe("completed");
  });
});

describe("no operation replaces a file", () => {
  it("refuses an image.generate output that already exists and leaves it untouched", async () => {
    writeFileSync(join(cwd, "keep.png"), "original");
    expect(refusal(await cli("image.generate", mockImage("keep.png")))).toMatch(/will not overwrite/);
    expect(readFileSync(join(cwd, "keep.png"), "utf-8")).toBe("original");
  });
});

describe("MCP inputs", () => {
  it("refuses an input outside the workspace before reading it", async () => {
    writeFileSync(join(outside, "secret.png"), renderMockPng({ prompt: "secret", width: 8, height: 8 }));
    expect(refusal(await mcp("media.inspect", { input: join(outside, "secret.png") }))).toMatch(/outside the workspace/);
    symlinkSync(join(outside, "secret.png"), join(cwd, "alias.png"));
    expect(refusal(await mcp("media.inspect", { input: "alias.png" }))).toMatch(/outside the workspace/);
  });
});

describe.skipIf(!ffmpegToolsAvailable())("inputs are judged by content", () => {
  // A text playlist named .png: FFmpeg's HLS or concat demuxer would read the file it names into the output.
  const PLAYLIST = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\nfile:///etc/hosts\n#EXT-X-ENDLIST\n";

  it("refuses a playlist disguised as an image for resize, thumbnail, and inspect", async () => {
    writeFileSync(join(cwd, "evil.png"), PLAYLIST);
    expect(refusal(await cli("media.resize", { input: "evil.png", width: 16, height: 16, output: "o.png" }))).toMatch(/application\/octet-stream/);
    expect(refusal(await cli("media.thumbnail", { input: "evil.png", width: 16, height: 16, output: "t.png" }))).toMatch(/application\/octet-stream/);
    expect(refusal(await cli("media.inspect", { input: "evil.png" }))).toMatch(/application\/octet-stream/);
    expect(existsSync(join(cwd, "o.png"))).toBe(false);
  });

  it("keeps FFmpeg on the file protocol and the media demuxers even when called directly", () => {
    writeFileSync(join(cwd, "list.m3u8"), PLAYLIST);
    const opened = spawnSync("ffprobe", ["-v", "error", ...SAFE_INPUT_ARGS, "-show_format", join(cwd, "list.m3u8")]);
    expect(opened.status).not.toBe(0);
  });

  it("refuses a resize onto an existing file", async () => {
    writeFileSync(join(cwd, "src.png"), renderMockPng({ prompt: "src", width: 40, height: 20 }));
    writeFileSync(join(cwd, "taken.png"), "original");
    expect(refusal(await cli("media.resize", { input: "src.png", width: 20, height: 10, output: "taken.png" }))).toMatch(/will not overwrite/);
    expect(readFileSync(join(cwd, "taken.png"), "utf-8")).toBe("original");
  });
});
