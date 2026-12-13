/**
 * Where a real-provider image.generate writes, on the real request and
 * file-write path (only `fetch` is faked):
 *
 * - A format conversion (JPEG bytes for a .png output) happens in a private
 *   temporary directory: a symlink planted at the old sibling name
 *   `<output>.source.jpg` is never followed, and nothing is written beside
 *   the output.
 * - The output is created exclusively: a file that appears at the output
 *   while the provider works is not replaced.
 * - For an agent (via mcp), the bounds are checked again right before the
 *   write: a directory swapped for a symlink to outside the workspace while
 *   the provider works receives nothing.
 * - The key is the one the request's workspace resolves to (its own .env),
 *   not the one around the calling process's working directory.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { FAKE_PNG, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { detectImageFormat } from "../utils/image-file.js";
import { executeOperation } from "./execute.js";

let root: string;
let cwd: string;
let outside: string;
let net: FakeProviderNetwork;
let jpeg: Buffer;
const savedEnv = { ...process.env };

/** The JPEG fixture is made with FFmpeg, so these tests skip where it is not installed, as the other FFmpeg tests do. */
const hasFfmpeg = ffmpegToolsAvailable();

beforeAll(() => {
  if (!hasFfmpeg) return;
  const dir = mkdtempSync(join(tmpdir(), "vibe-jpeg-"));
  writeFileSync(join(dir, "in.png"), FAKE_PNG);
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", join(dir, "in.png"), join(dir, "out.jpg")]);
  jpeg = readFileSync(join(dir, "out.jpg"));
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-exec-write-"));
  cwd = join(root, "work");
  outside = join(root, "outside");
  mkdirSync(cwd);
  mkdirSync(outside);
  for (const key of ["GOOGLE_API_KEY", "XAI_API_KEY", "OPENAI_API_KEY"]) delete process.env[key];
  process.env.OPENAI_API_KEY = "test-openai";
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

/** Answer the OpenAI image route with these bytes, running `meanwhile` first (the provider "working"). */
function answerWith(bytes: Buffer, meanwhile: () => void = () => undefined): void {
  net.on("POST", "api.openai.com", /^\/v1\/images\/generations$/, () => {
    meanwhile();
    return jsonResponse({ data: [{ b64_json: bytes.toString("base64") }] });
  });
}

describe.skipIf(!hasFfmpeg)("real-provider image.generate writes only its checked output", () => {
  it("converts in a private directory and never follows a planted <output>.source.jpg symlink", async () => {
    answerWith(jpeg);
    const victim = join(outside, "victim.jpg");
    symlinkSync(victim, join(cwd, "card.png.source.jpg"));

    const result = await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "card.png" } }, { cwd, via: "mcp" });

    expect(result.ok && result.receipt.status).toBe("completed");
    expect(detectImageFormat(readFileSync(join(cwd, "card.png")))).toBe("png");
    expect(existsSync(victim)).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(cwd).sort()).toEqual(["card.png", "card.png.source.jpg"]);
  });

  it("does not replace a file that appears at the output while the provider works", async () => {
    answerWith(FAKE_PNG, () => writeFileSync(join(cwd, "card.png"), "someone else's file"));

    const result = await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "card.png" } }, { cwd, via: "cli" });

    expect(result.ok && result.receipt.status).not.toBe("completed");
    expect(readFileSync(join(cwd, "card.png"), "utf-8")).toBe("someone else's file");
  });

  it("for an agent, writes nothing outside when the output's directory becomes a symlink while the provider works", async () => {
    answerWith(FAKE_PNG, () => symlinkSync(outside, join(cwd, "out")));

    const result = await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "out/card.png" } }, { cwd, via: "mcp" });

    expect(result.ok && result.receipt.status).not.toBe("completed");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("uses the key of the request's workspace, not the one around the process's working directory", async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.VIBE_NO_DOTENV = "";
    const here = join(root, "caller");
    mkdirSync(here);
    writeFileSync(join(here, ".env"), "OPENAI_API_KEY=key-of-the-caller\n");
    writeFileSync(join(cwd, ".env"), "OPENAI_API_KEY=key-of-the-workspace\n");
    vi.spyOn(process, "cwd").mockReturnValue(here);
    answerWith(FAKE_PNG);

    const result = await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "x", output: "card.png" } }, { cwd, via: "mcp" });

    expect(result.ok && result.receipt.status).toBe("completed");
    const sent = net.to("api.openai.com").map((req) => req.headers.authorization ?? req.headers.Authorization);
    expect(sent).toEqual(["Bearer key-of-the-workspace"]);
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
  });
});
