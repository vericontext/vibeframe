/**
 * `vibe workflow` and `vibe run` on workflow files.
 *
 * In process, on the fake provider network with a runtime running: every
 * invalid workflow is refused by the validate executor and by the run
 * executor `vibe run` uses, with its stable code and the step at fault,
 * before anything runs (no request, no job, no journal write, no file).
 *
 * From the built CLI, with no key in reach (a few spawns, run in
 * parallel): the cycle, unknown-reference and artifact-type refusals
 * through `vibe workflow validate --json` and `vibe run --json` (non-zero
 * exit, the journal unchanged); `vibe run --dry-run` and
 * `vibe workflow estimate` in JSON and text, priced at what
 * `estimateOperation` gives each step, with the unpriced step unknown, no
 * job and no output file; and `vibe workflow plan --json` for a fan-out
 * and fan-in.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import { journalPath } from "../jobs/paths.js";
import { add, formatUsd, parseUsd } from "../policy/money.js";
import { startRuntime, type RuntimeHandle } from "../runtime/runtime.js";
import { createFakeProviderNetwork } from "../testing/fake-provider-network.js";
import { executeWorkflowRun, executeWorkflowValidate } from "../workflow/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");

let root: string;
let cwd: string;
let stateDir: string;
let env: NodeJS.ProcessEnv;

/** A file input the cases can use. */
const STILL = `
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", width: 32, height: 18, output: still.png }`;

/** One invalid workflow per refusal, with the code and the step it must name. */
const INVALID: Record<string, { yaml: string; code: string; step?: string; inputs?: Record<string, unknown> }> = {
  cycle: {
    code: "WORKFLOW_CYCLE",
    step: "a",
    yaml: `version: 1
name: cycle
steps:
  - id: a
    operation: media.resize
    params: { input: "\${{ steps.b.output }}", width: 8, height: 8, output: a.png }
  - id: b
    operation: media.resize
    params: { input: "\${{ steps.a.output }}", width: 8, height: 8, output: b.png }
`,
  },
  "unknown-reference": {
    code: "WORKFLOW_UNKNOWN_REFERENCE",
    step: "small",
    yaml: `version: 1
name: ghost
steps:${STILL}
  - id: small
    operation: media.resize
    params: { input: "\${{ steps.ghost.output }}", width: 8, height: 8, output: small.png }
`,
  },
  "artifact-type": {
    code: "WORKFLOW_ARTIFACT_TYPE_MISMATCH",
    step: "final",
    yaml: `version: 1
name: mismatch
steps:${STILL}
  - id: final
    operation: media.transcode
    params: { input: "\${{ steps.still.output }}", output: final.mp4 }
`,
  },
  "unsupported-version": {
    code: "WORKFLOW_VERSION_UNSUPPORTED",
    yaml: `version: 2
name: future
steps:${STILL}
`,
  },
  "unknown-operation": {
    code: "WORKFLOW_UNKNOWN_OPERATION",
    step: "render",
    yaml: `version: 1
name: unknown operation
steps:
  - id: render
    operation: video.render
    params: { prompt: "x" }
`,
  },
  "unknown-parameter": {
    code: "WORKFLOW_UNKNOWN_PARAMETER",
    step: "still",
    yaml: `version: 1
name: unknown parameter
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", output: still.png, style: noir }
`,
  },
  "duplicate-step": {
    code: "WORKFLOW_DUPLICATE_STEP",
    step: "still",
    yaml: `version: 1
name: duplicate
steps:${STILL}${STILL}
`,
  },
  "missing-input": {
    code: "WORKFLOW_INPUT_MISSING",
    yaml: `version: 1
name: missing input
inputs:
  subject: { type: string }
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "\${{ inputs.subject }}", output: still.png }
`,
  },
  "wrong-input-type": {
    code: "WORKFLOW_INPUT_INVALID",
    inputs: { seconds: "five" },
    yaml: `version: 1
name: wrong input
inputs:
  seconds: { type: integer }
steps:
  - id: clip
    operation: video.generate
    params: { provider: mock, prompt: "a boat", duration: "\${{ inputs.seconds }}", output: clip.mp4 }
`,
  },
};

/** A mock still, a probe of it, a paid video step and a paid step whose duration comes from the probe (unpriced). */
const PAID = `version: 1
name: paid
budget: { usd: "50" }
steps:${STILL}
  - id: probe
    operation: media.inspect
    params: { input: "\${{ steps.still.output }}" }
  - id: clip
    operation: video.generate
    params: { provider: grok, prompt: "a boat drifts", duration: 5, output: clip.mp4 }
  - id: more
    operation: video.generate
    params: { provider: grok, prompt: "more", duration: "\${{ steps.probe.result.width }}", output: more.mp4 }
`;

/** One root fans out to two steps that fan back in to an approval. */
const FAN = `version: 1
name: fan
parallelism: 2
steps:${STILL}
  - id: left
    operation: media.resize
    params: { input: "\${{ steps.still.output }}", width: 16, height: 9, output: left.png }
  - id: right
    operation: media.resize
    params: { input: "\${{ steps.still.output }}", width: 8, height: 4, output: right.png }
  - id: review
    operation: approval
    needs: [left, right]
`;

const WRITTEN = ["fan.yaml", "paid.yaml", ...Object.keys(INVALID).map((name) => `${name}.yaml`)].sort();

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workflow-cli-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  const config = join(root, ".config");
  mkdirSync(cwd);
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
  for (const [name, { yaml }] of Object.entries(INVALID)) writeFileSync(join(cwd, `${name}.yaml`), yaml);
  writeFileSync(join(cwd, "paid.yaml"), PAID);
  writeFileSync(join(cwd, "fan.yaml"), FAN);
  // A journal that exists, so "unchanged" means something.
  const runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
  await runtime.stop();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { cwd, env: { ...env, ...extraEnv }, encoding: "utf-8", timeout: 90_000 },
      (_error, stdout, stderr) => resolveRun({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

function journal(): string {
  return readFileSync(journalPath(stateDir), "utf-8");
}

describe("invalid workflows, in process with a runtime running", () => {
  it("are refused by validate and run with their code and step, before any request, job, journal write or file", async () => {
    const net = createFakeProviderNetwork();
    net.install();
    const runtime: RuntimeHandle = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    try {
      const before = journal();
      for (const [name, expected] of Object.entries(INVALID)) {
        const options = { file: `${name}.yaml`, cwd, via: "cli" as const, stateDir, inputs: expected.inputs ?? {} };
        for (const [label, result] of [
          ["validate", await executeWorkflowValidate(options)],
          ["run", await executeWorkflowRun({ ...options, waitTimeoutMs: 1_000 })],
        ] as const) {
          if (result.success) throw new Error(`${name} (${label}) was accepted`);
          expect(result.failure.code, `${name} (${label})`).toBe(expected.code);
          expect(result.failure.exitCode, `${name} (${label})`).not.toBe(0);
          if (expected.step) expect(result.failure.data?.step, `${name} (${label})`).toBe(expected.step);
        }
      }
      expect(net.requests).toHaveLength(0);
      expect(runtime.store.listJobs()).toEqual([]);
      expect(runtime.store.listWorkflowRuns()).toEqual([]);
      expect(journal()).toBe(before);
      expect(readdirSync(cwd).sort()).toEqual(WRITTEN);
    } finally {
      await runtime.stop();
      net.uninstall();
    }
  });
});

/** Valid definitions whose first step its own operation refuses, with the code it refuses with. */
const FIRST_STEP_REFUSED: Record<string, { yaml: string; code: string; step: string }> = {
  "missing-file": {
    code: "NOT_FOUND",
    step: "convert",
    yaml: `version: 1
name: missing file
steps:
  - id: convert
    operation: media.transcode
    params: { input: missing.mp4, output: converted.mp4 }
`,
  },
  "no-key": {
    code: "API_KEY_MISSING",
    step: "clip",
    yaml: `version: 1
name: no key
steps:
  - id: clip
    operation: video.generate
    params: { provider: grok, prompt: "a boat drifts", duration: 5, output: clip.mp4 }
`,
  },
  "taken-output": {
    code: "USAGE_ERROR",
    step: "still",
    yaml: `version: 1
name: taken output
steps:${STILL}
`,
  },
};

describe("workflows whose first step its own operation refuses, in process with a runtime running", () => {
  it("are refused by validate and at run start with that step named, before any request, job, run, journal write or file", async () => {
    const dir = join(root, "first-steps");
    mkdirSync(dir);
    for (const [name, { yaml }] of Object.entries(FIRST_STEP_REFUSED)) writeFileSync(join(dir, `${name}.yaml`), yaml);
    writeFileSync(join(dir, "still.png"), "taken");
    const written = readdirSync(dir).sort();
    const net = createFakeProviderNetwork();
    net.install();
    const runtime: RuntimeHandle = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    try {
      const before = journal();
      for (const [name, expected] of Object.entries(FIRST_STEP_REFUSED)) {
        const options = { file: `${name}.yaml`, cwd: dir, via: "cli" as const, stateDir };
        for (const [label, result] of [
          ["validate", await executeWorkflowValidate(options)],
          ["run", await executeWorkflowRun({ ...options, waitTimeoutMs: 1_000 })],
        ] as const) {
          if (result.success) throw new Error(`${name} (${label}) was accepted`);
          expect(result.failure.code, `${name} (${label})`).toBe(expected.code);
          expect(result.failure.exitCode, `${name} (${label})`).not.toBe(0);
          expect(result.failure.data?.step, `${name} (${label})`).toBe(expected.step);
        }
      }
      expect(net.requests).toHaveLength(0);
      expect(runtime.store.listJobs()).toEqual([]);
      expect(runtime.store.listWorkflowRuns()).toEqual([]);
      expect(journal()).toBe(before);
      expect(readdirSync(dir).sort()).toEqual(written);
    } finally {
      await runtime.stop();
      net.uninstall();
    }
  });
});

describe("the built CLI on workflow files", () => {
  it("refuses a cycle, an unknown reference and an artifact type mismatch in validate and run, exiting non-zero", async () => {
    const before = journal();
    const cases = ["cycle", "unknown-reference", "artifact-type"];
    const runs = await Promise.all(
      cases.flatMap((name) => [
        cli(["workflow", "validate", `${name}.yaml`, "--json", "--state-dir", stateDir]),
        cli(["run", `${name}.yaml`, "--json", "--state-dir", stateDir]),
      ]),
    );
    runs.forEach((result, index) => {
      const expected = INVALID[cases[Math.floor(index / 2)]];
      expect(result.code, result.stderr).toBe(2);
      expect(result.stdout).toBe("");
      const error = JSON.parse(result.stderr) as { success: boolean; code: string; data: { step?: string } };
      expect(error).toMatchObject({ success: false, code: expected.code, data: { step: expected.step } });
    });
    expect(journal()).toBe(before);
    expect(readdirSync(cwd).sort()).toEqual(WRITTEN);
  }, 120_000);

  it("dry-runs and estimates a paid workflow at estimateOperation's figures, in JSON and text, with no job and no file", async () => {
    const emptyState = join(root, "dry-state");
    const [dryJson, dryText, estimateJson, estimateText] = await Promise.all([
      cli(["run", "paid.yaml", "--dry-run", "--json", "--state-dir", emptyState]),
      cli(["run", "paid.yaml", "--dry-run", "--state-dir", emptyState], { VIBE_HUMAN_OUTPUT: "1" }),
      cli(["workflow", "estimate", "paid.yaml", "--json", "--state-dir", emptyState]),
      cli(["workflow", "estimate", "paid.yaml", "--state-dir", emptyState], { VIBE_HUMAN_OUTPUT: "1" }),
    ]);

    const expected = await estimateOperation(
      { operation: "video.generate", params: { provider: "grok", prompt: "a boat drifts", duration: 5, output: "clip.mp4" } },
      { cwd, via: "cli", stateDir: emptyState },
    );
    if (!expected.ok) throw new Error(expected.failure.error);
    const clipUsd = expected.estimate.estimate.usd!;
    expect(parseUsd(clipUsd) > 0n).toBe(true);
    const total = formatUsd(add(parseUsd("0"), parseUsd(clipUsd)));

    expect(dryJson.code, dryJson.stderr).toBe(0);
    const dry = JSON.parse(dryJson.stdout) as {
      command: string;
      dryRun: boolean;
      data: { format: string; steps: Array<{ id: string; estimate: { status: string; usd?: string } }>; totalUsd: string; lowerBound: boolean; unknownSteps: string[]; budget: unknown };
    };
    expect(dry).toMatchObject({ command: "run", dryRun: true, data: { format: "workflow", totalUsd: total, lowerBound: true, unknownSteps: ["more"], budget: { usd: "50.00", exceeded: false } } });
    const byId = Object.fromEntries(dry.data.steps.map((step) => [step.id, step.estimate]));
    expect(byId.clip).toEqual(expected.estimate.estimate);
    expect(byId.still).toMatchObject({ status: "estimated", usd: "0.00" });
    expect(byId.more.status).toBe("unknown");
    expect(byId.more.usd).toBeUndefined();

    expect(estimateJson.code, estimateJson.stderr).toBe(0);
    const estimated = JSON.parse(estimateJson.stdout) as { command: string; data: { estimate: { totalUsd: string; steps: Array<{ id: string; estimate: unknown }> } } };
    expect(estimated.command).toBe("workflow estimate");
    expect(estimated.data.estimate.totalUsd).toBe(total);
    expect(estimated.data.estimate.steps.find((step) => step.id === "clip")?.estimate).toEqual(expected.estimate.estimate);

    for (const text of [dryText, estimateText]) {
      expect(text.code, text.stderr).toBe(0);
      expect(text.stdout).toMatch(new RegExp(`clip\\s+video\\.generate\\s+grok/\\S+\\s+\\$${clipUsd.replace(".", "\\.")}`));
      expect(text.stdout).toMatch(/more\s+video\.generate\s+grok\s+unknown/);
      expect(text.stdout).toContain(`Total: $${total}`);
      expect(text.stdout).toContain("lower bound: more unknown");
      expect(text.stdout).toContain("Budget: $50.00, within budget");
    }

    expect(existsSync(emptyState)).toBe(false);
    expect(readdirSync(cwd).sort()).toEqual(WRITTEN);
  }, 120_000);

  it("plans a fan-out and fan-in with each step's dependencies and the run groups", async () => {
    const result = await cli(["workflow", "plan", "fan.yaml", "--json", "--state-dir", stateDir]);
    expect(result.code, result.stderr).toBe(0);
    const { data } = JSON.parse(result.stdout) as { data: { plan: { parallelism: number; steps: Array<{ id: string; dependsOn: string[] }>; groups: string[][] } } };
    expect(data.plan.parallelism).toBe(2);
    expect(data.plan.steps.map((step) => [step.id, step.dependsOn])).toEqual([
      ["still", []],
      ["left", ["still"]],
      ["right", ["still"]],
      ["review", ["left", "right"]],
    ]);
    expect(data.plan.groups).toEqual([["still"], ["left", "right"], ["review"]]);
  }, 60_000);
});
