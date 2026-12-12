/**
 * Malicious workflow input cannot escape the workspace or execute anything.
 *
 * Through the executors `vibe workflow validate` and `vibe run` use, on an
 * in-process runtime and the fake provider network:
 * - a file input or an output parameter that resolves outside the working
 *   directory (`../`, an absolute path, a symlink) is refused with
 *   WORKFLOW_PATH_OUTSIDE_ROOT before any job starts or file is written;
 * - shell metacharacters (`; touch`, `$(...)`, backticks, `|`, `&&`,
 *   newlines) in a prompt and in file names that reach FFmpeg are literal
 *   data: the steps run (or a control character is refused) and the marker
 *   file never appears;
 * - a `shell`/`exec` step, or a step with a command field, is refused at
 *   validation;
 * - `${ENV}` text stays literal, `${{ env.X }}` is refused, and a secret set
 *   in the environment appears in no plan, estimate, receipt or error.
 * The workflow module itself spawns no process: FFmpeg runs only inside
 * contract operations, through execSafe with argument arrays.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "./_shared/ffmpeg-gate.js";
import { renderMockPng } from "../execution/mock-image.js";
import { HARNESS_KEYS, openWorkflowHarness, type WorkflowHarness } from "../testing/workflow-harness.js";
import { executeWorkflowEstimate, executeWorkflowPlan, executeWorkflowValidate, type WorkflowReceipt } from "../workflow/index.js";

const WORKFLOW_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "workflow");
const MARKER = "vibe-pwned-marker";

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Every place a command run by a shell could have dropped the marker. */
function markerAbsent(harness: WorkflowHarness): void {
  for (const dir of [harness.cwd, harness.root, harness.stateDir, process.cwd()]) {
    expect(existsSync(join(dir, MARKER)), `${MARKER} in ${dir}`).toBe(false);
  }
}

function nothingRan(harness: WorkflowHarness): void {
  expect(harness.net.requests).toHaveLength(0);
  expect(harness.runtime.store.listJobs()).toEqual([]);
  expect(harness.runtime.store.listWorkflowRuns()).toEqual([]);
}

async function refusedRun(harness: WorkflowHarness, file: string, inputs: Record<string, unknown> = {}) {
  const result = await harness.run(file, { inputs });
  if (result.success) throw new Error(`${file} was accepted`);
  return result.failure;
}

const yamlString = (value: string) => JSON.stringify(value);

describe("paths outside the allowed roots", () => {
  it("are refused in a file input: traversal, absolute and through a symlink", async () => {
    h = await openWorkflowHarness();
    writeFileSync(join(h.root, "outside.png"), renderMockPng({ prompt: "outside", width: 8, height: 8 }));
    symlinkSync(h.root, join(h.cwd, "link"));
    const file = h.file(
      "frame.yaml",
      `version: 1
name: frame
inputs:
  frame: { type: image }
steps:
  - id: small
    operation: media.resize
    params: { input: "\${{ inputs.frame }}", width: 4, height: 4, output: small.png }
`,
    );
    for (const frame of ["../outside.png", join(h.root, "outside.png"), "link/outside.png"]) {
      const validated = await executeWorkflowValidate({ file, cwd: h.cwd, via: "cli", stateDir: h.stateDir, inputs: { frame } });
      expect(validated.success, frame).toBe(false);
      const failure = await refusedRun(h, file, { frame });
      expect(failure, frame).toMatchObject({ code: "WORKFLOW_PATH_OUTSIDE_ROOT", data: { input: "frame" } });
    }
    nothingRan(h);
    expect(existsSync(join(h.cwd, "small.png"))).toBe(false);
  });

  it("are refused in an output parameter: traversal, absolute and through a symlink", async () => {
    h = await openWorkflowHarness();
    symlinkSync(h.root, join(h.cwd, "link"));
    for (const [name, output] of [
      ["traversal", "../escape.png"],
      ["absolute", join(h.root, "escape.png")],
      ["symlink", "link/escape.png"],
    ]) {
      const file = h.file(
        `${name}.yaml`,
        `version: 1
name: ${name}
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", width: 8, height: 8, output: ${yamlString(output)} }
`,
      );
      const failure = await refusedRun(h, file);
      expect(failure, name).toMatchObject({ code: "WORKFLOW_PATH_OUTSIDE_ROOT", data: { step: "still", parameter: "output" } });
    }
    nothingRan(h);
    expect(existsSync(join(h.root, "escape.png"))).toBe(false);
  });
});

const METACHARACTERS = [`; touch ${MARKER}`, `$(touch ${MARKER})`, `\`touch ${MARKER}\``, `| touch ${MARKER}`, `&& touch ${MARKER}`, `\ntouch ${MARKER}\n`];

describe("shell metacharacters", () => {
  it("in a prompt are literal data in the job request, and nothing runs", async () => {
    h = await openWorkflowHarness();
    const steps = METACHARACTERS.map(
      (text, index) => `  - id: still${index}
    operation: image.generate
    params: { provider: mock, prompt: ${yamlString(`a boat ${text}`)}, width: 8, height: 8, output: still${index}.png }`,
    );
    const file = h.file("prompts.yaml", `version: 1\nname: prompts\nparallelism: 4\nsteps:\n${steps.join("\n")}\n`);
    const result = await h.run(file);
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.run.status).toBe("completed");
    METACHARACTERS.forEach((text, index) => {
      const job = h!.runtime.store.getJob(result.run.steps[`still${index}`].jobId!);
      expect(job?.request.params.prompt).toBe(`a boat ${text}`);
    });
    markerAbsent(h);
  });

  it.skipIf(!ffmpegToolsAvailable())(
    "in file names that reach FFmpeg are literal paths, and nothing runs",
    async () => {
      h = await openWorkflowHarness();
      // Newlines are control characters, which a file parameter refuses; the rest become file names.
      const names = METACHARACTERS.filter((text) => !text.includes("\n"));
      const steps = names.flatMap((text, index) => [
        `  - id: clip${index}
    operation: video.generate
    params: { provider: mock, prompt: "a boat", image: "\${{ steps.still.output }}", duration: 1, output: ${yamlString(`clip${index} ${text}.mp4`)} }`,
        `  - id: final${index}
    operation: media.transcode
    params: { input: "\${{ steps.clip${index}.output }}", output: ${yamlString(`final${index} ${text}.mp4`)} }`,
      ]);
      const file = h.file(
        "names.yaml",
        `version: 1
name: names
parallelism: 2
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", width: 32, height: 18, output: still.png }
${steps.join("\n")}
`,
      );
      const result = await h.run(file, { waitTimeoutMs: 90_000 });
      if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
      expect(result.run.status).toBe("completed");
      const receipt = result.receipt as WorkflowReceipt;
      names.forEach((text, index) => {
        const final = receipt.steps.find((step) => step.id === `final${index}`);
        expect(final?.artifacts[0]?.path).toBe(join(h!.cwd, `final${index} ${text}.mp4`));
        expect(existsSync(join(h!.cwd, `final${index} ${text}.mp4`))).toBe(true);
      });
      markerAbsent(h);

      const newline = h.file(
        "newline.yaml",
        `version: 1
name: newline
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", width: 8, height: 8, output: ${yamlString(`still\ntouch ${MARKER}.png`)} }
`,
      );
      const failure = await refusedRun(h, newline);
      expect(failure.code).toMatch(/^WORKFLOW_/);
      expect(failure.data?.step).toBe("still");
      markerAbsent(h);
    },
    120_000,
  );
});

describe("steps that would run a command", () => {
  it("are refused at validation: shell and exec operations, and a step with a command field", async () => {
    h = await openWorkflowHarness();
    for (const [name, step, code] of [
      ["shell", `{ id: sh, operation: shell, params: { command: "touch ${MARKER}" } }`, "WORKFLOW_UNKNOWN_OPERATION"],
      ["exec", `{ id: sh, operation: exec, params: { argv: [touch, ${MARKER}] } }`, "WORKFLOW_UNKNOWN_OPERATION"],
      ["script", `{ id: sh, operation: script.run, params: { source: "touch ${MARKER}" } }`, "WORKFLOW_UNKNOWN_OPERATION"],
      ["run-field", `{ id: sh, operation: approval, run: "touch ${MARKER}" }`, "WORKFLOW_INVALID"],
      ["command-field", `{ id: sh, operation: approval, command: "touch ${MARKER}" }`, "WORKFLOW_INVALID"],
    ]) {
      const file = h.file(`${name}.yaml`, `version: 1\nname: ${name}\nsteps:\n  - ${step}\n`);
      const failure = await refusedRun(h, file);
      expect(failure, name).toMatchObject({ code, data: { step: "sh" } });
    }
    nothingRan(h);
    markerAbsent(h);
  });

  it("never come from the workflow module: it imports no process API", () => {
    const sources = readdirSync(WORKFLOW_SRC).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const text = readFileSync(join(WORKFLOW_SRC, name), "utf-8");
      expect(text, name).not.toMatch(/child_process|\bexecSync\b|\bspawn\(|\bexecFile\(|\bexecSafe\(/);
    }
  });
});

describe("environment variables", () => {
  it("are never read into a workflow, and a secret in the environment reaches no plan, estimate, receipt or error", async () => {
    h = await openWorkflowHarness();
    const secret = `s3cret-${randomBytes(8).toString("hex")}`;
    process.env.WORKFLOW_SECRET_PROBE = secret;
    const literal = `\${WORKFLOW_SECRET_PROBE} $WORKFLOW_SECRET_PROBE %WORKFLOW_SECRET_PROBE%`;
    const file = h.file(
      "env.yaml",
      `version: 1
name: env
inputs:
  note: { type: string, default: ${yamlString(literal)} }
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "\${{ inputs.note }} and ${literal}", width: 8, height: 8, output: still.png }
`,
    );
    const options = { file, cwd: h.cwd, via: "cli" as const, stateDir: h.stateDir };
    const seen: unknown[] = [];
    seen.push(await executeWorkflowValidate(options), await executeWorkflowPlan(options), await executeWorkflowEstimate(options));

    const result = await h.run(file);
    if (!result.success) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    expect(result.run.status).toBe("completed");
    const job = h.runtime.store.getJob(result.run.steps.still.jobId!);
    expect(job?.request.params.prompt).toBe(`${literal} and ${literal}`);
    seen.push(result, h.record(result.run.id), await h.inspect(result.run.id));

    const envRef = h.file(
      "env-ref.yaml",
      `version: 1
name: env ref
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "\${{ env.WORKFLOW_SECRET_PROBE }}", width: 8, height: 8, output: ref.png }
`,
    );
    const refusedRef = await refusedRun(h, envRef);
    expect(refusedRef).toMatchObject({ code: "WORKFLOW_UNKNOWN_REFERENCE", data: { step: "still", reference: "env.WORKFLOW_SECRET_PROBE" } });

    const envParam = h.file(
      "env-param.yaml",
      `version: 1
name: env param
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "x", output: "\${WORKFLOW_SECRET_PROBE}.png", width: "\${WORKFLOW_SECRET_PROBE}" }
`,
    );
    const refusedParam = await refusedRun(h, envParam);
    expect(refusedParam.code).toBe("WORKFLOW_INVALID_PARAMETER");
    seen.push(refusedRef, refusedParam);

    const text = JSON.stringify(seen);
    expect(text).not.toContain(secret);
    for (const key of Object.values(HARNESS_KEYS)) expect(text).not.toContain(key);
    delete process.env.WORKFLOW_SECRET_PROBE;
  });
});
