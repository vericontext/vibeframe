/**
 * `vibe operation execute --outcome` from the built CLI as its own OS
 * process, with the mock providers and the local FFmpeg (no key, no
 * network, nothing paid).
 *
 * A 2-second mock clip against a contract that requires 4 to 6 seconds is
 * `partial`: the process exits non-zero, and with --json its error
 * envelope carries the receipt with execution and integrity passed,
 * compliance failed with the expected range and the measured duration,
 * semantic evaluation not performed, and status partial. As human output
 * (VIBE_HUMAN_OUTPUT, since the process has no terminal) it prints the status, the four verdicts and the stop reason. A clip
 * that meets its contract exits 0 with the outcome section in the receipt.
 */

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "./_shared/ffmpeg-gate.js";
import type { Receipt } from "../execution/contract.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
// Three cold CLI processes, each drawing or encoding with FFmpeg.
const TEST_TIMEOUT_MS = 60_000;

let root: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-operation-outcome-")));
  cwd = join(root, "work");
  mkdirSync(cwd);
  const config = join(root, ".config");
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config, VIBEFRAME_RUNTIME_DIR: join(root, "state"), VIBE_TAKES: "off" };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function vibe(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: "utf-8", timeout: 30_000 }, (_error, stdout, stderr) => {
      done({ code: child.exitCode, stdout, stderr });
    });
  });
}

const FRAME = { provider: "mock", prompt: "a paper boat", width: 64, height: 36, output: "frame.png" };
const clip = (output: string) => ({ provider: "mock", prompt: "a paper boat drifts", image: "frame.png", duration: 2, output });
const FOUR_TO_SIX = { requirements: { format: "video/mp4", durationSeconds: { min: 4, max: 6 } } };

describe.skipIf(!ffmpegToolsAvailable())("vibe operation execute --outcome (built CLI)", () => {
  it(
    "prints partial and exits non-zero for a 2-second mock clip that must last 4 to 6 seconds, and 0 for one that meets its contract",
    async () => {
      const frame = await vibe(["operation", "execute", "image.generate", "--params", JSON.stringify(FRAME), "--json"]);
      expect(frame.code, frame.stderr).toBe(0);

      const json = await vibe(["operation", "execute", "video.generate", "--params", JSON.stringify(clip("short.mp4")), "--outcome", JSON.stringify(FOUR_TO_SIX), "--json"]);
      expect(json.code).not.toBe(0);
      expect(json.stdout).toBe("");
      const envelope = JSON.parse(json.stderr) as { success: boolean; data: { receipt: Receipt } };
      expect(envelope.success).toBe(false);
      const receipt = envelope.data.receipt;
      expect(receipt.status).toBe("partial");
      expect(receipt.error?.code).toBe("OUTCOME_UNMET");
      const outcome = receipt.outcome;
      if (!outcome) throw new Error("the receipt has no outcome section");
      expect(outcome.verdicts.execution.status).toBe("passed");
      expect(outcome.verdicts.integrity.status).toBe("passed");
      expect(outcome.verdicts.compliance.status).toBe("failed");
      const duration = outcome.verdicts.compliance.checks.find((check) => check.name === "duration");
      expect(duration).toMatchObject({ status: "failed", expected: expect.stringContaining("4 to 6") });
      expect(duration?.actual).toMatch(/^2(\.\d+)? s/);
      expect(outcome.semantic.status).toBe("not_performed");
      expect(outcome.submissions).toBe(1);

      // Without a terminal the CLI answers in JSON unless asked for human output.
      const human = await vibe(["operation", "execute", "video.generate", "--params", JSON.stringify(clip("short-again.mp4")), "--outcome", JSON.stringify(FOUR_TO_SIX)], { VIBE_HUMAN_OUTPUT: "1" });
      expect(human.code).not.toBe(0);
      expect(human.stderr).toContain("partial");
      expect(human.stderr).toMatch(/outcome: stopped attempts_exhausted/);
      expect(human.stderr).toMatch(/compliance failed/);
      expect(human.stderr).toMatch(/duration: expected 4 to 6/);
      expect(human.stderr).toMatch(/attempt 1 mock/);

      const met = await vibe(["operation", "execute", "video.generate", "--params", JSON.stringify(clip("fits.mp4")), "--outcome", JSON.stringify({ requirements: { format: "video/mp4", durationSeconds: { min: 1, max: 3 } } }), "--json"]);
      expect(met.code, met.stderr).toBe(0);
      const completed = (JSON.parse(met.stdout) as { data: { receipt: Receipt } }).data.receipt;
      expect(completed.status).toBe("completed");
      expect(completed.outcome).toMatchObject({ stopReason: "outcome_met", verdicts: { compliance: { status: "passed" } } });
    },
    TEST_TIMEOUT_MS,
  );
});
