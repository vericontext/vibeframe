/**
 * A local-only policy lets local work run: the mock provider and the FFmpeg
 * operations complete with real FFmpeg, and each receipt carries the
 * policy's decision, no reservation, and an exact zero cost that validates
 * against the committed receipt schema. The same policy refuses a remote
 * provider in the same state directory.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { writePolicy } from "../policy/policy.js";
import type { ExecutionContext, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let cwd: string;
let stateRoot: string;
let ctx: ExecutionContext;

const LOCAL_ONLY_DECISION = { outcome: "allowed", rules: ["local_only"] };

beforeAll(() => {
  if (!ffmpegToolsAvailable()) return;
  cwd = mkdtempSync(join(tmpdir(), "vibe-exec-policy-ffmpeg-"));
  stateRoot = mkdtempSync(join(tmpdir(), "vibe-exec-policy-ffmpeg-state-"));
  ctx = { cwd, via: "cli", stateDir: join(stateRoot, "runtime") };
  const written = writePolicy(ctx.stateDir as string, { localOnly: true });
  if (!written.ok) throw new Error(`policy refused: ${written.failure.error}`);
});

afterAll(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  if (stateRoot) rmSync(stateRoot, { recursive: true, force: true });
});

async function run(operation: string, params: Record<string, unknown>): Promise<Receipt> {
  const result = await executeOperation({ operation, params }, ctx);
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  expect(result.receipt.status).toBe("completed");
  expect(result.receipt.accounting).toEqual({
    policy: LOCAL_ONLY_DECISION,
    reservation: null,
    cost: { status: "confirmed", usd: "0.00", basis: "none" },
  });
  expect(validateReceipt(result.receipt)).toBe(true);
  return result.receipt;
}

describe.skipIf(!ffmpegToolsAvailable())("a local-only policy", () => {
  it("runs the mock provider, media.resize, media.thumbnail and media.inspect to receipts with accounting", async () => {
    const generated = await run("image.generate", { provider: "mock", prompt: "local only", width: 320, height: 180, output: "gen.png" });
    expect(generated.provider).toBe("mock");
    expect(existsSync(join(cwd, "gen.png"))).toBe(true);

    const resized = await run("media.resize", { input: "gen.png", width: 160, height: 90, output: "small.png" });
    expect(resized.outputs[0]).toMatchObject({ width: 160, height: 90 });

    const thumb = await run("media.thumbnail", { input: "gen.png", width: 64, height: 64, output: "thumb.jpg" });
    expect(thumb.outputs[0]).toMatchObject({ mimeType: "image/jpeg", width: 64, height: 64 });

    const inspected = await run("media.inspect", { input: "gen.png" });
    expect(inspected.result).toBeDefined();
  });

  it("refuses a remote provider in the same state directory", async () => {
    const result = await executeOperation({ operation: "image.generate", params: { provider: "openai", prompt: "remote", output: "remote.png" } }, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe("POLICY_DENIED");
      expect(result.failure.data?.rule).toBe("local_only");
    }
    expect(existsSync(join(cwd, "remote.png"))).toBe(false);
  });
});
