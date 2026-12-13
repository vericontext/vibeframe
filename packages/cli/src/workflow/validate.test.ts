/**
 * Workflow validation refuses a bad definition before anything runs, with
 * one stable code per problem and the step (and parameter, reference or
 * input) at fault named in `data`. Every refusal here leaves the provider
 * network untouched and writes nothing. The loader tells workflows from
 * legacy pipelines and refuses a file that mixes them.
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { StructuredError } from "../commands/output.js";
import { renderMockPng } from "../execution/mock-image.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { detectFormat, loadWorkflow } from "./load.js";
import { validateSteps, validateWorkflow, type WorkflowContext } from "./validate.js";

let root: string;
let cwd: string;
let stateDir: string;
let ctx: WorkflowContext;
let net: FakeProviderNetwork;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-workflow-validate-"));
  cwd = join(root, "project");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  ctx = { cwd, via: "cli", stateDir };
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(() => {
  net.uninstall();
  rmSync(root, { recursive: true, force: true });
});

type Definition = Record<string, unknown> & { steps: Array<Record<string, unknown>> };

/** The keyless example: mock image, mock image-to-video, local transcode. */
function example(): Definition {
  return {
    version: 1,
    name: "mock image to video",
    inputs: { prompt: { type: "string", default: "a paper boat at dawn" } },
    steps: [
      { id: "still", operation: "image.generate", params: { provider: "mock", prompt: "${{ inputs.prompt }}", output: "still.png", width: 64, height: 36 } },
      { id: "clip", operation: "video.generate", params: { provider: "mock", prompt: "${{ inputs.prompt }}", image: "${{ steps.still.output }}", output: "clip.mp4" } },
      { id: "final", operation: "media.transcode", params: { input: "${{ steps.clip.output }}", output: "final.mp4" } },
    ],
  };
}

function withStep(definition: Definition, index: number, step: Record<string, unknown>): Definition {
  const steps = [...definition.steps];
  steps[index] = step;
  return { ...definition, steps };
}

async function refused(definition: unknown, inputs: Record<string, unknown> = {}): Promise<StructuredError> {
  const result = await validateWorkflow(definition, inputs, ctx);
  if (result.ok) throw new Error("expected the workflow to be refused");
  expect(result.failure.success).toBe(false);
  expect(result.failure.exitCode).not.toBe(0);
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd).filter((name) => !name.startsWith("given-"))).toEqual([]);
  return result.failure;
}

describe("validateWorkflow accepts", () => {
  it("the keyless example, with its dependencies worked out and the input default applied", async () => {
    const result = await validateWorkflow(example(), {}, ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const { workflow, inputs } = result.validated;
    expect(workflow.version).toBe("1");
    expect(workflow.parallelism).toBe(2);
    expect(workflow.budget).toBeNull();
    expect(workflow.steps.map((s) => [s.id, s.dependsOn])).toEqual([
      ["still", []],
      ["clip", ["still"]],
      ["final", ["clip"]],
    ]);
    expect(inputs).toEqual({ prompt: "a paper boat at dawn" });
    expect(net.requests).toHaveLength(0);
  });

  it("the version as a string, a budget normalized to a decimal string, needs, when, retry and an approval step", async () => {
    const definition: Definition = {
      ...example(),
      version: "1",
      budget: { usd: "2.5" },
      parallelism: 1,
      inputs: { prompt: { type: "string", default: "boat" }, transcode: { type: "boolean", default: true } },
    };
    definition.steps = [
      definition.steps[0],
      { id: "review", operation: "approval", needs: ["still"] },
      { ...definition.steps[1], needs: ["review"], retry: { maxAttempts: 2 } },
      { ...definition.steps[2], when: { ref: "inputs.transcode", equals: true } },
    ];
    const result = await validateWorkflow(definition, { transcode: "false" }, ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.validated.workflow.budget).toEqual({ usd: "2.50" });
    expect(result.validated.inputs.transcode).toBe(false);
    const byId = Object.fromEntries(result.validated.workflow.steps.map((s) => [s.id, s]));
    expect(byId.clip.dependsOn).toEqual(["still", "review"]);
    expect(byId.clip.retry).toEqual({ maxAttempts: 2 });
    expect(byId.final.when).toEqual({ ref: "inputs.transcode", equals: true });
  });

  // validate checks the first steps can run, and a contract cannot be measured where FFmpeg is missing.
  it.skipIf(!ffmpegToolsAvailable())("an outcome contract on a step, parsed by the contract and kept on the normalized step", async () => {
    const still = { requirements: { format: "image/png", resolution: { width: 64, height: 36 }, aspectRatio: "16:9" }, maxSpendUsd: "0.05" };
    const clip = { requirements: { format: "video/mp4", durationSeconds: { min: 1.5, max: 2.5 }, audio: "absent", artifactCount: 1 }, attempts: { max: 3 }, semantic: { evaluator: "mock" } };
    let definition = withStep(example(), 0, { ...example().steps[0], outcome: still });
    definition = withStep(definition, 1, { ...example().steps[1], outcome: clip, retry: { maxAttempts: 2 } });
    const result = await validateWorkflow(definition, {}, ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const byId = Object.fromEntries(result.validated.workflow.steps.map((s) => [s.id, s]));
    expect(byId.still.outcome).toEqual(still);
    expect(byId.clip.outcome).toEqual(clip);
    // A step without a contract has no outcome member at all, so its definition hashes as before.
    expect(Object.hasOwn(byId.final, "outcome")).toBe(false);
    expect(await validateSteps(result.validated, ctx)).toEqual({ ok: true });
    expect(net.requests).toHaveLength(0);
  });

  it("environment-variable syntax as literal text, never read", async () => {
    process.env.WORKFLOW_SECRET_PROBE = "s3cret-value";
    try {
      const definition = withStep(example(), 0, {
        id: "still",
        operation: "image.generate",
        params: { provider: "mock", prompt: "${WORKFLOW_SECRET_PROBE} $still.output ; touch marker", output: "still.png", width: 64, height: 36 },
      });
      const result = await validateWorkflow(definition, {}, ctx);
      if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
      expect(JSON.stringify(result.validated)).not.toContain("s3cret-value");
      expect(result.validated.workflow.steps[0].params.prompt).toBe("${WORKFLOW_SECRET_PROBE} $still.output ; touch marker");
    } finally {
      delete process.env.WORKFLOW_SECRET_PROBE;
    }
  });
});

describe("validateWorkflow refuses", () => {
  it("an unsupported version with WORKFLOW_VERSION_UNSUPPORTED", async () => {
    const failure = await refused({ ...example(), version: 2 });
    expect(failure.code).toBe("WORKFLOW_VERSION_UNSUPPORTED");
    expect(failure.data).toMatchObject({ version: 2 });
  });

  it("a malformed shape with WORKFLOW_INVALID naming the step", async () => {
    expect((await refused({ ...example(), name: "" })).code).toBe("WORKFLOW_INVALID");
    expect((await refused({ ...example(), steps: [] })).code).toBe("WORKFLOW_INVALID");
    expect((await refused({ ...example(), budget: { usd: 2 } })).code).toBe("WORKFLOW_INVALID");
    expect((await refused({ ...example(), env: { HOME: "x" } })).code).toBe("WORKFLOW_INVALID");
    const failure = await refused(withStep(example(), 2, { ...example().steps[2], retry: { maxAttempts: 0 } }));
    expect(failure.code).toBe("WORKFLOW_INVALID");
    expect(failure.data).toMatchObject({ step: "final", path: "steps[2].retry" });
    const extra = await refused(withStep(example(), 1, { ...example().steps[1], run: "echo hi" }));
    expect(extra.code).toBe("WORKFLOW_INVALID");
    expect(extra.data).toMatchObject({ step: "clip" });
  });

  it("a malformed outcome contract with WORKFLOW_INVALID naming the step and the path, with the contract's own message", async () => {
    const cases: Array<{ index: number; outcome: unknown; says: RegExp }> = [
      { index: 0, outcome: "4 seconds", says: /outcome must be a JSON object/ },
      { index: 0, outcome: { retries: 2 }, says: /unknown member "retries"/ },
      { index: 0, outcome: { requirements: { durationSeconds: { min: 1 } } }, says: /durationSeconds cannot apply to image\.generate/ },
      { index: 0, outcome: { requirements: { format: "video/mp4" } }, says: /format of image\.generate must be one of/ },
      { index: 1, outcome: { requirements: { durationSeconds: { min: 6, max: 4 } } }, says: /min \(6\) is above its max \(4\)/ },
      { index: 1, outcome: { attempts: { max: 11 } }, says: /outcome\.attempts must be/ },
      { index: 1, outcome: { maxSpendUsd: 0.5 }, says: /maxSpendUsd must be a non-negative decimal string/ },
      { index: 1, outcome: { semantic: { evaluator: "oracle" } }, says: /not a known evaluator/ },
      { index: 2, outcome: { requirements: { audio: "loud" } }, says: /audio must be "required" or "absent"/ },
    ];
    for (const { index, outcome, says } of cases) {
      const step = example().steps[index];
      const failure = await refused(withStep(example(), index, { ...step, outcome }));
      expect(failure.code).toBe("WORKFLOW_INVALID");
      expect(failure.error).toMatch(says);
      expect(failure.error).toContain(`step "${String(step.id)}"`);
      expect(failure.data).toMatchObject({ step: step.id, path: `steps[${index}].outcome` });
    }
  });

  it("an outcome contract on an approval step, which writes no artifact", async () => {
    const definition = example();
    definition.steps = [definition.steps[0], { id: "review", operation: "approval", needs: ["still"], outcome: { attempts: { max: 1 } } }, definition.steps[1], definition.steps[2]];
    const failure = await refused(definition);
    expect(failure.code).toBe("WORKFLOW_INVALID");
    expect(failure.data).toMatchObject({ step: "review", path: "steps[1].outcome" });
  });

  it("a step that mixes action and operation with WORKFLOW_MIXED_FORMAT", async () => {
    const failure = await refused(withStep(example(), 1, { ...example().steps[1], action: "generate-video" }));
    expect(failure.code).toBe("WORKFLOW_MIXED_FORMAT");
  });

  it("an unknown operation, a shell or exec step included, with WORKFLOW_UNKNOWN_OPERATION", async () => {
    for (const operation of ["shell", "exec", "script", "image.upscale"]) {
      const failure = await refused(withStep(example(), 2, { id: "final", operation, params: { command: "touch marker" } }));
      expect(failure.code).toBe("WORKFLOW_UNKNOWN_OPERATION");
      expect(failure.data).toMatchObject({ step: "final", operation });
    }
  });

  it("an unknown parameter with WORKFLOW_UNKNOWN_PARAMETER naming it", async () => {
    const failure = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.clip.output }}", output: "f.mp4", codec: "h265" } }));
    expect(failure.code).toBe("WORKFLOW_UNKNOWN_PARAMETER");
    expect(failure.data).toEqual({ step: "final", parameter: "codec" });
    const approval = await refused(withStep(example(), 2, { id: "final", operation: "approval", params: { note: "x" } }));
    expect(approval.code).toBe("WORKFLOW_UNKNOWN_PARAMETER");
    expect(approval.data).toEqual({ step: "final", parameter: "note" });
  });

  it("a wrongly typed, missing or unbuildable parameter with WORKFLOW_INVALID_PARAMETER", async () => {
    const typed = await refused(withStep(example(), 0, { ...example().steps[0], params: { ...(example().steps[0].params as object), width: "wide" } }));
    expect(typed.code).toBe("WORKFLOW_INVALID_PARAMETER");
    expect(typed.data).toEqual({ step: "still", parameter: "width" });

    const missing = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.clip.output }}" } }));
    expect(missing.code).toBe("WORKFLOW_INVALID_PARAMETER");
    expect(missing.data).toEqual({ step: "final", parameter: "output" });

    const output = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.clip.output }}", output: "${{ steps.clip.output }}" } }));
    expect(output.code).toBe("WORKFLOW_INVALID_PARAMETER");
    expect(output.data).toMatchObject({ step: "final", parameter: "output" });

    const fromInput = await refused({ ...example(), inputs: { prompt: { type: "string", default: "x" }, size: { type: "string", default: "big" } }, steps: [{ ...example().steps[0], params: { ...(example().steps[0].params as object), width: "${{ inputs.size }}" } }] });
    expect(fromInput.code).toBe("WORKFLOW_INVALID_PARAMETER");
    expect(fromInput.data).toEqual({ step: "still", parameter: "width" });

    for (const name of ["still\ntouch marker.png", "still\t.png"]) {
      const control = await refused(withStep(example(), 0, { ...example().steps[0], params: { ...(example().steps[0].params as object), output: name } }));
      expect(control.code, JSON.stringify(name)).toBe("WORKFLOW_INVALID_PARAMETER");
      expect(control.data, JSON.stringify(name)).toEqual({ step: "still", parameter: "output" });
    }
  });

  it("a duplicate step id with WORKFLOW_DUPLICATE_STEP", async () => {
    const failure = await refused(withStep(example(), 2, { ...example().steps[2], id: "clip" }));
    expect(failure.code).toBe("WORKFLOW_DUPLICATE_STEP");
    expect(failure.data).toEqual({ step: "clip" });
  });

  it("a reference to a missing step or input, in params, needs or when, with WORKFLOW_UNKNOWN_REFERENCE", async () => {
    const param = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.ghost.output }}", output: "f.mp4" } }));
    expect(param.code).toBe("WORKFLOW_UNKNOWN_REFERENCE");
    expect(param.data).toEqual({ step: "final", parameter: "input", reference: "steps.ghost.output" });

    const needs = await refused(withStep(example(), 2, { ...example().steps[2], needs: ["ghost"] }));
    expect(needs.code).toBe("WORKFLOW_UNKNOWN_REFERENCE");
    expect(needs.data).toEqual({ step: "final", reference: "ghost" });

    const when = await refused(withStep(example(), 2, { ...example().steps[2], when: { ref: "steps.ghost.status", equals: "completed" } }));
    expect(when.code).toBe("WORKFLOW_UNKNOWN_REFERENCE");
    expect(when.data).toEqual({ step: "final", reference: "steps.ghost.status" });

    const input = await refused(withStep(example(), 0, { ...example().steps[0], params: { ...(example().steps[0].params as object), prompt: "${{ inputs.nope }}" } }));
    expect(input.code).toBe("WORKFLOW_UNKNOWN_REFERENCE");
    expect(input.data).toEqual({ step: "still", parameter: "prompt", reference: "inputs.nope" });

    const env = await refused(withStep(example(), 0, { ...example().steps[0], params: { ...(example().steps[0].params as object), prompt: "${{ env.HOME }}" } }));
    expect(env.code).toBe("WORKFLOW_UNKNOWN_REFERENCE");
    expect(env.data).toEqual({ step: "still", parameter: "prompt", reference: "env.HOME" });
  });

  it("a dependency cycle with WORKFLOW_CYCLE naming the steps on it", async () => {
    const definition: Definition = {
      version: 1,
      name: "cycle",
      steps: [
        { id: "a", operation: "media.resize", params: { input: "${{ steps.c.output }}", width: 8, height: 8, output: "a.png" } },
        { id: "b", operation: "media.resize", params: { input: "${{ steps.a.output }}", width: 8, height: 8, output: "b.png" } },
        { id: "c", operation: "media.resize", params: { input: "${{ steps.b.output }}", width: 8, height: 8, output: "c.png" } },
      ],
    };
    const failure = await refused(definition);
    expect(failure.code).toBe("WORKFLOW_CYCLE");
    expect(failure.data).toEqual({ step: "a", cycle: ["a", "c", "b", "a"] });

    const self = await refused({ version: 1, name: "self", steps: [{ id: "only", operation: "approval", needs: ["only"] }] });
    expect(self.code).toBe("WORKFLOW_CYCLE");
    expect(self.data).toEqual({ step: "only", cycle: ["only", "only"] });
  });

  it("an output of the wrong media kind, or of a step that writes no file, with WORKFLOW_ARTIFACT_TYPE_MISMATCH", async () => {
    const image = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.still.output }}", output: "final.mp4" } }));
    expect(image.code).toBe("WORKFLOW_ARTIFACT_TYPE_MISMATCH");
    expect(image.data).toMatchObject({ step: "final", parameter: "input", reference: "steps.still.output", expected: ["video"], actual: ["image"] });

    const definition = example();
    definition.steps = [
      { id: "probe", operation: "media.inspect", params: { input: "given-clip.mp4" } },
      { id: "final", operation: "media.transcode", params: { input: "${{ steps.probe.output }}", output: "final.mp4" } },
    ];
    const noFile = await refused(definition);
    expect(noFile.code).toBe("WORKFLOW_ARTIFACT_TYPE_MISMATCH");
    expect(noFile.data).toMatchObject({ step: "final", parameter: "input", reference: "steps.probe.output" });
  });

  it("a file input of the wrong media kind with WORKFLOW_ARTIFACT_TYPE_MISMATCH", async () => {
    writeFileSync(join(cwd, "given-frame.png"), renderMockPng({ prompt: "frame", width: 8, height: 8 }));
    const definition: Definition = {
      version: 1,
      name: "wrong kind",
      inputs: { frame: { type: "image" } },
      steps: [{ id: "final", operation: "media.transcode", params: { input: "${{ inputs.frame }}", output: "final.mp4" } }],
    };
    const failure = await refused(definition, { frame: "given-frame.png" });
    expect(failure.code).toBe("WORKFLOW_ARTIFACT_TYPE_MISMATCH");
    expect(failure.data).toMatchObject({ step: "final", parameter: "input", reference: "inputs.frame" });
  });

  it("a missing input with WORKFLOW_INPUT_MISSING", async () => {
    const failure = await refused({ ...example(), inputs: { prompt: { type: "string" } } });
    expect(failure.code).toBe("WORKFLOW_INPUT_MISSING");
    expect(failure.data).toEqual({ input: "prompt" });
  });

  it("a wrongly typed, undeclared or unreadable input with WORKFLOW_INPUT_INVALID", async () => {
    const typed = await refused({ ...example(), inputs: { prompt: { type: "string" }, seconds: { type: "integer" } } }, { prompt: "x", seconds: "five" });
    expect(typed.code).toBe("WORKFLOW_INPUT_INVALID");
    expect(typed.data).toEqual({ input: "seconds" });

    const undeclared = await refused(example(), { style: "noir" });
    expect(undeclared.code).toBe("WORKFLOW_INPUT_INVALID");
    expect(undeclared.data).toEqual({ input: "style" });

    writeFileSync(join(cwd, "given-notes.png"), "not an image");
    const image = { ...example(), inputs: { prompt: { type: "string", default: "x" }, frame: { type: "image" } } };
    const content = await refused(image, { frame: "given-notes.png" });
    expect(content.code).toBe("WORKFLOW_INPUT_INVALID");
    expect(content.data).toEqual({ input: "frame" });

    const absent = await refused(image, { frame: "given-absent.png" });
    expect(absent.code).toBe("WORKFLOW_INPUT_INVALID");
  });

  it("a file input or a literal file parameter outside the allowed roots with WORKFLOW_PATH_OUTSIDE_ROOT", async () => {
    writeFileSync(join(root, "outside.png"), renderMockPng({ prompt: "outside", width: 8, height: 8 }));
    const image = { ...example(), inputs: { prompt: { type: "string", default: "x" }, frame: { type: "image" } } };

    for (const path of ["../outside.png", join(root, "outside.png")]) {
      const failure = await refused(image, { frame: path });
      expect(failure.code).toBe("WORKFLOW_PATH_OUTSIDE_ROOT");
      expect(failure.data).toEqual({ input: "frame" });
    }

    symlinkSync(root, join(cwd, "given-link"));
    const linked = await refused(image, { frame: "given-link/outside.png" });
    expect(linked.code).toBe("WORKFLOW_PATH_OUTSIDE_ROOT");

    const output = await refused(withStep(example(), 2, { ...example().steps[2], params: { input: "${{ steps.clip.output }}", output: "../escape.mp4" } }));
    expect(output.code).toBe("WORKFLOW_PATH_OUTSIDE_ROOT");
    expect(output.data).toEqual({ step: "final", parameter: "output" });

    const viaInput = await refused({ ...example(), inputs: { prompt: { type: "string", default: "x" }, out: { type: "string", default: "/etc/vibe-escape.mp4" } }, steps: [example().steps[0], example().steps[1], { ...example().steps[2], params: { input: "${{ steps.clip.output }}", output: "${{ inputs.out }}" } }] });
    expect(viaInput.code).toBe("WORKFLOW_PATH_OUTSIDE_ROOT");
    expect(viaInput.data).toEqual({ step: "final", parameter: "output" });
  });

  it("a file parameter built from a step's result or with text around a step reference, which no check could bound before the run", async () => {
    const escapes = [
      "${{ steps.clip.output }}/../../../outside.mp4",
      "../../${{ steps.clip.output }}",
      "${{ steps.clip.result.provider }}/../../../outside.mp4",
      "${{ steps.clip.result.provider }}",
    ];
    for (const input of escapes) {
      const failure = await refused(withStep(example(), 2, { ...example().steps[2], params: { input, output: "final.mp4" } }));
      expect(failure.code, input).toBe("WORKFLOW_INVALID_PARAMETER");
      expect(failure.data, input).toMatchObject({ step: "final", parameter: "input" });
    }
  });

  it("but accepts a file input inside the runtime's artifact store", async () => {
    mkdirSync(join(stateDir, "artifacts"), { recursive: true });
    writeFileSync(join(stateDir, "artifacts", "frame.png"), renderMockPng({ prompt: "kept", width: 8, height: 8 }));
    const definition: Definition = {
      version: 1,
      name: "from the store",
      inputs: { frame: { type: "image" } },
      steps: [{ id: "small", operation: "media.resize", params: { input: "${{ inputs.frame }}", width: 4, height: 4, output: "small.png" } }],
    };
    const result = await validateWorkflow(definition, { frame: join(stateDir, "artifacts", "frame.png") }, ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.validated.inputs.frame).toBe(join(stateDir, "artifacts", "frame.png"));
  });
});

describe("validateSteps", () => {
  it("runs the contract's checks on the steps that depend on no other step, naming the step it refuses", async () => {
    const result = await validateWorkflow(example(), {}, ctx);
    if (!result.ok) throw new Error(result.failure.error);
    expect(await validateSteps(result.validated, ctx)).toEqual({ ok: true });

    writeFileSync(join(cwd, "still.png"), "taken");
    const taken = await validateSteps(result.validated, ctx);
    if (taken.ok) throw new Error("expected the taken output to be refused");
    expect(taken.failure.code).toBe("USAGE_ERROR");
    expect(taken.failure.data).toMatchObject({ step: "still" });
    expect(net.requests).toHaveLength(0);
  });

  it("checks a first step's outcome contract with the contract, so a first attempt over its maxSpendUsd is refused with the step named", async () => {
    const over: Definition = {
      version: 1,
      name: "over the contract",
      steps: [{ id: "clip", operation: "video.generate", params: { provider: "grok", prompt: "a boat drifts", duration: 5, output: "clip.mp4" }, outcome: { maxSpendUsd: "0.000001" } }],
    };
    const result = await validateWorkflow(over, {}, ctx);
    if (!result.ok) throw new Error(result.failure.error);
    const refused = await validateSteps(result.validated, ctx);
    if (refused.ok) throw new Error("expected the first attempt over maxSpendUsd to be refused");
    expect(refused.failure.code).toBe("POLICY_DENIED");
    expect(refused.failure.data).toMatchObject({ step: "clip", rule: "outcome_max_spend", maxSpendUsd: "0.000001" });
    expect(net.requests).toHaveLength(0);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("leaves out a step whose condition is false, and refuses it with its own code once the condition holds", async () => {
    const paid: Definition = {
      version: 1,
      name: "maybe paid",
      inputs: { paid: { type: "boolean", default: false } },
      steps: [{ id: "clip", operation: "video.generate", when: { ref: "inputs.paid", equals: true }, params: { provider: "grok", prompt: "a boat drifts", duration: 5, output: "clip.mp4" } }],
    };
    const skipped = await validateWorkflow(paid, {}, ctx);
    if (!skipped.ok) throw new Error(skipped.failure.error);
    expect(await validateSteps(skipped.validated, ctx)).toEqual({ ok: true });

    const held = await validateWorkflow(paid, { paid: true }, ctx);
    if (!held.ok) throw new Error(held.failure.error);
    const refused = await validateSteps(held.validated, ctx);
    if (refused.ok) throw new Error("expected the step with no key to be refused");
    expect(refused.failure.code).toBe("API_KEY_MISSING");
    expect(refused.failure.data).toMatchObject({ step: "clip" });
    expect(net.requests).toHaveLength(0);
    expect(readdirSync(cwd)).toEqual([]);
  });
});

describe("the loader", () => {
  it("tells workflows, legacy pipelines and mixed files apart", () => {
    expect(detectFormat({ steps: [{ id: "a", operation: "media.inspect" }] })).toBe("workflow");
    expect(detectFormat({ version: 1, steps: [{ id: "a", action: "generate-image" }] })).toBe("legacy");
    expect(detectFormat({ steps: [{ id: "a", operation: "media.inspect" }, { id: "b", action: "generate-image" }] })).toBe("mixed");
    expect(detectFormat({ steps: [{ id: "a", operation: "media.inspect", action: "generate-image" }] })).toBe("mixed");
    expect(detectFormat({ name: "no steps" })).toBe("legacy");
    expect(detectFormat("text")).toBe("legacy");
  });

  it("loads a workflow file, and leaves legacy files and non-YAML to the legacy loader", async () => {
    writeFileSync(join(cwd, "flow.yaml"), "version: 1\nname: demo\nsteps:\n  - id: probe\n    operation: media.inspect\n    params:\n      input: clip.mp4\n");
    const loaded = await loadWorkflow("flow.yaml", { cwd });
    expect(loaded).toMatchObject({ ok: true, format: "workflow", path: join(cwd, "flow.yaml") });

    const legacy = await loadWorkflow({ text: "version: 1\nname: old\nsteps:\n  - id: a\n    action: generate-image\n" });
    expect(legacy).toMatchObject({ ok: true, format: "legacy", reason: "action-steps" });
    expect(await loadWorkflow({ text: "name: [unclosed" })).toMatchObject({ ok: true, format: "legacy", reason: "not-yaml" });
    expect(await loadWorkflow({ text: "name: no steps\n" })).toMatchObject({ ok: true, format: "legacy", reason: "no-steps" });
  });

  it("refuses a mixed file, an unsupported version, custom tags and a missing file", async () => {
    const mixed = await loadWorkflow({ text: "version: 1\nname: m\nsteps:\n  - id: a\n    operation: media.inspect\n  - id: b\n    action: generate-image\n" });
    expect(mixed).toMatchObject({ ok: false, failure: { code: "WORKFLOW_MIXED_FORMAT" } });
    const version = await loadWorkflow({ text: "version: 9\nname: v\nsteps:\n  - id: a\n    operation: media.inspect\n" });
    expect(version).toMatchObject({ ok: false, failure: { code: "WORKFLOW_VERSION_UNSUPPORTED" } });
    const tagged = await loadWorkflow({ text: "version: 1\nname: t\nsteps:\n  - id: a\n    operation: media.inspect\n    params:\n      input: !env HOME\n" });
    expect(tagged).toMatchObject({ ok: false, failure: { code: "WORKFLOW_INVALID" } });
    expect(await loadWorkflow("absent.yaml", { cwd })).toMatchObject({ ok: false, failure: { code: "NOT_FOUND" } });
  });
});
