/**
 * The committed keyless example, docs/examples/workflows/mock-image-to-video.yaml,
 * end to end: mock image generate, mock image-to-video and a local FFmpeg
 * transcode, on an in-process runtime with no provider key in the
 * environment and an empty config home, run through the executor
 * `vibe run` uses. The workflow receipt lists the three steps completed,
 * each with its job, its execution receipt, its output artifact with a
 * sha256 that matches the file and its cost; the final file is a video
 * ffprobe reads. The example validates against the committed workflow
 * schema and the receipt against the committed workflow receipt schema.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "./_shared/ffmpeg-gate.js";
import { probeMedia } from "../execution/local-media.js";
import { startRuntime, type RuntimeHandle } from "../runtime/runtime.js";
import { hashFile } from "../takes/take.js";
import { workflowReceiptValidator } from "../testing/workflow-harness.js";
import { executeWorkflowRun, type WorkflowReceipt } from "../workflow/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "..", "..", "..", "..");
const EXAMPLE = join(REPO, "docs", "examples", "workflows", "mock-image-to-video.yaml");
const WORKFLOW_SCHEMA = join(REPO, "packages", "cli", "schemas", "workflow", "workflow.schema.json");

const KEY_SHAPED = /_(API_KEY|API_SECRET|API_TOKEN|ACCESS_KEY_ID|SECRET_ACCESS_KEY)$/;

let root: string;
let cwd: string;
let stateDir: string;
let runtime: RuntimeHandle | undefined;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(() => {
  savedEnv = { ...process.env };
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workflow-example-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  const configHome = join(root, "config");
  mkdirSync(configHome);
  for (const name of Object.keys(process.env)) {
    if (KEY_SHAPED.test(name)) delete process.env[name];
  }
  process.env.VIBEFRAME_CONFIG_HOME = configHome;
  process.env.VIBE_TAKES = "off";
});

afterAll(async () => {
  await runtime?.stop();
  process.env = savedEnv;
  rmSync(root, { recursive: true, force: true });
});

describe("the committed example workflow", () => {
  it("validates against the committed workflow schema", () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(JSON.parse(readFileSync(WORKFLOW_SCHEMA, "utf-8")) as Record<string, unknown>);
    const definition = parse(readFileSync(EXAMPLE, "utf-8")) as unknown;
    expect(validate(definition), JSON.stringify(validate.errors)).toBe(true);
  });

  it.skipIf(!ffmpegToolsAvailable())(
    "runs with no keys and returns a receipt with three completed steps, their artifacts and costs",
    async () => {
      expect(Object.keys(process.env).filter((name) => KEY_SHAPED.test(name))).toEqual([]);
      runtime = await startRuntime({ stateDir, pollIntervalMs: 20 });

      const result = await executeWorkflowRun({ file: EXAMPLE, cwd, via: "cli", stateDir, waitPollMs: 20, waitTimeoutMs: 90_000 });
      if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
      expect(result.run.status).toBe("completed");
      const receipt = result.receipt as WorkflowReceipt;
      expect(receipt).toBeDefined();

      const validateReceipt = workflowReceiptValidator();
      expect(validateReceipt(receipt), JSON.stringify(validateReceipt.errors)).toBe(true);
      expect(receipt).toMatchObject({ schemaVersion: "1", status: "completed", runId: result.run.id, workflow: { name: "mock-image-to-video", version: "1" } });

      expect(receipt.steps.map((step) => [step.id, step.operation, step.status])).toEqual([
        ["still", "image.generate", "completed"],
        ["clip", "video.generate", "completed"],
        ["final", "media.transcode", "completed"],
      ]);
      const expectedFiles = { still: "still.png", clip: "clip.mp4", final: "final.mp4" } as const;
      for (const step of receipt.steps) {
        // The step's durable job, and its execution receipt.
        expect(step.jobId).toMatch(/^job_/);
        expect(runtime.store.getJob(step.jobId!)?.state).toBe("completed");
        expect(step.executionId).toEqual(expect.any(String));
        expect(step.receipt).toMatchObject({ status: "completed", executionId: step.executionId, jobId: step.jobId });
        // Its output, hashed.
        expect(step.artifacts).toHaveLength(1);
        const artifact = step.artifacts[0];
        expect(artifact.path).toBe(join(cwd, "workflow-output", expectedFiles[step.id as keyof typeof expectedFiles]));
        const hashed = await hashFile(artifact.path);
        expect(artifact.sha256).toBe(hashed.sha256);
        expect(artifact.bytes).toBe(hashed.bytes);
        // Its cost: nothing is billed for the mock provider or local FFmpeg.
        expect(step.cost).toMatchObject({ usd: "0.00" });
      }
      expect(receipt.totals).toMatchObject({ estimatedUsd: "0.00", confirmedUsd: "0.00", committedUsd: "0.00", unknownSteps: [] });
      expect(receipt.budget).toMatchObject({ limit: "0.10", reserved: "0.00", settled: "0.00" });

      const final = receipt.steps[2].artifacts[0];
      expect(final.mimeType).toBe("video/mp4");
      const probe = (await probeMedia(final.path)) as { streams: Array<{ codec_type: string; codec_name: string }>; format: { duration: string } };
      expect(probe.streams.some((stream) => stream.codec_type === "video" && stream.codec_name === "h264")).toBe(true);
      expect(Number(probe.format.duration)).toBeGreaterThan(0);

      // No key or anything like one reached the receipt.
      expect(JSON.stringify(receipt)).not.toMatch(/api[_-]?key|secret/i);
    },
    120_000,
  );
});
