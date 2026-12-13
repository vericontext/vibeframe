/**
 * The committed workflow definition schema: versioned and strict, it
 * accepts the definitions the validator accepts and rejects unknown fields,
 * operations outside the contract (a shell step) and unsupported versions.
 * Its operation list is the contract's plus `approval`. A step's outcome
 * contract is the execution request schema's outcome definition, mirrored
 * member for member; the workflow receipt schema takes a step receipt with
 * an outcome section.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OPERATION_IDS } from "../execution/contract.js";
import { APPROVAL_OPERATION, MAX_PARALLELISM, MAX_STEP_ATTEMPTS, WORKFLOW_INPUT_TYPES, WORKFLOW_VERSION } from "./types.js";
import { workflowReceiptValidator } from "../testing/workflow-harness.js";
import { validateWorkflow } from "./validate.js";

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "workflow");
const REQUEST_SCHEMA = resolve(SCHEMA_DIR, "..", "execution", "request.schema.json");
const M8_RECEIPT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "execution", "fixtures", "receipts", "m8-outcome.json");
const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, "workflow.schema.json"), "utf-8")) as Record<string, unknown> & {
  properties: Record<string, Record<string, unknown>>;
  $defs: Record<string, { properties: Record<string, Record<string, unknown>> }>;
};
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateSchema = ajv.compile(schema);

const FIXTURES: Record<string, string> = {
  example: `
version: 1
name: mock image to video
description: A keyless workflow.
inputs:
  prompt:
    type: string
    default: a paper boat at dawn
steps:
  - id: still
    operation: image.generate
    params:
      provider: mock
      prompt: \${{ inputs.prompt }}
      output: still.png
      width: 64
      height: 36
  - id: clip
    operation: video.generate
    params:
      provider: mock
      prompt: \${{ inputs.prompt }}
      image: \${{ steps.still.output }}
      output: clip.mp4
  - id: final
    operation: media.transcode
    params:
      input: \${{ steps.clip.output }}
      output: final.mp4
`,
  gated: `
version: "1"
name: gated and conditional
budget:
  usd: "1.50"
parallelism: 1
inputs:
  prompt:
    type: string
    default: a lighthouse
  transcode:
    type: boolean
    default: true
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "\${{ inputs.prompt }}", output: still.png, width: 32, height: 32 }
  - id: review
    operation: approval
    needs: [still]
  - id: clip
    operation: video.generate
    needs: [review]
    retry: { maxAttempts: 2 }
    params: { provider: mock, prompt: "A clip of \${{ inputs.prompt }}", image: "\${{ steps.still.output }}", output: clip.mp4, duration: 2 }
  - id: final
    operation: media.transcode
    when: { ref: inputs.transcode, equals: true }
    params: { input: "\${{ steps.clip.output }}", output: final.mov }
`,
  outcome: `
version: 1
name: outcome contracts
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: a lighthouse, output: still.png, width: 64, height: 36 }
    outcome:
      requirements: { format: image/png, resolution: { width: 64, height: 36 }, aspectRatio: "16:9", artifactCount: 1 }
      maxSpendUsd: "0.05"
  - id: clip
    operation: video.generate
    params: { provider: mock, prompt: a lighthouse at night, image: "\${{ steps.still.output }}", output: clip.mp4, duration: 2 }
    outcome:
      requirements: { format: video/mp4, durationSeconds: { min: 1.5, max: 2.5 }, audio: absent }
      attempts: { max: 3 }
      maxSpendUsd: "0.10"
      semantic: { evaluator: mock }
`,
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-workflow-schema-"));
  mkdirSync(join(root, "project"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function expectValid(value: unknown): void {
  const ok = validateSchema(value);
  expect(validateSchema.errors ?? []).toEqual([]);
  expect(ok).toBe(true);
}

describe("the committed workflow schema", () => {
  it("is versioned and matches the code's operations, input types and limits", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe("https://vibeframe.ai/schemas/workflow/workflow.schema.json");
    expect(schema.properties.version.enum).toEqual([Number(WORKFLOW_VERSION), WORKFLOW_VERSION]);
    expect(schema.properties.parallelism.maximum).toBe(MAX_PARALLELISM);
    expect(schema.additionalProperties).toBe(false);
    const step = schema.$defs.step.properties;
    expect(step.operation.enum).toEqual([...OPERATION_IDS, APPROVAL_OPERATION]);
    expect((step.retry.properties as Record<string, { maximum: number }>).maxAttempts.maximum).toBe(MAX_STEP_ATTEMPTS);
    expect(schema.$defs.input.properties.type.enum).toEqual([...WORKFLOW_INPUT_TYPES]);
    expect(step.outcome.$ref).toBe("#/$defs/outcome");
  });

  it("mirrors the execution request schema's outcome definition exactly", () => {
    const request = JSON.parse(readFileSync(REQUEST_SCHEMA, "utf-8")) as { $defs: Record<string, unknown> };
    expect(schema.$defs.outcome).toEqual(request.$defs.outcome);
  });

  it("rejects a malformed step outcome: an unknown member, a numeric spend limit, too many attempts, a bad audio value", () => {
    const base = parse(FIXTURES.outcome) as Record<string, unknown> & { steps: Array<Record<string, unknown>> };
    const withOutcome = (outcome: unknown) => ({ ...base, steps: [{ ...base.steps[0], outcome }, base.steps[1]] });
    expect(validateSchema(withOutcome({ retries: 2 }))).toBe(false);
    expect(validateSchema(withOutcome({ maxSpendUsd: 0.05 }))).toBe(false);
    expect(validateSchema(withOutcome({ attempts: { max: MAX_STEP_ATTEMPTS + 1 } }))).toBe(false);
    expect(validateSchema(withOutcome({ requirements: { audio: "loud" } }))).toBe(false);
    expect(validateSchema(withOutcome({ requirements: { durationSeconds: {} } }))).toBe(false);
    expectValid(withOutcome({ attempts: { max: MAX_STEP_ATTEMPTS } }));
  });

  it("accepts the fixture definitions, which the validator accepts too", async () => {
    for (const [name, text] of Object.entries(FIXTURES)) {
      const definition = parse(text) as unknown;
      expectValid(definition);
      const result = await validateWorkflow(definition, {}, { cwd: join(root, "project"), via: "cli", stateDir: join(root, "state") });
      if (!result.ok) throw new Error(`${name}: ${result.failure.code}: ${result.failure.error}`);
    }
  });

  it("rejects an unknown field, a shell step, an unsupported version, a numeric budget and a bad condition", () => {
    const base = parse(FIXTURES.example) as Record<string, unknown> & { steps: Array<Record<string, unknown>> };
    expect(validateSchema({ ...base, env: { HOME: "/root" } })).toBe(false);
    expect(validateSchema({ ...base, steps: [{ id: "run", operation: "shell", params: { command: "rm -rf ." } }] })).toBe(false);
    expect(validateSchema({ ...base, steps: [{ ...base.steps[0], action: "generate-image" }] })).toBe(false);
    expect(validateSchema({ ...base, version: 2 })).toBe(false);
    expect(validateSchema({ ...base, budget: { usd: 2 } })).toBe(false);
    expect(validateSchema({ ...base, steps: [{ ...base.steps[0], when: { ref: "inputs.prompt", equals: "a", in: ["b"] } }] })).toBe(false);
    expect(validateSchema({ ...base, steps: [{ ...base.steps[0], id: "has.dot" }] })).toBe(false);
    expect(validateSchema({ ...base, steps: [] })).toBe(false);
  });
});

describe("the committed workflow receipt schema", () => {
  it("takes a step receipt with an outcome section, completed or partial", () => {
    const executed = JSON.parse(readFileSync(M8_RECEIPT, "utf-8")) as Record<string, unknown> & { executionId: string };
    const receipt = (status: "completed" | "failed", stepReceipt: Record<string, unknown>) => ({
      schemaVersion: "1",
      workflow: { name: "outcome contracts", version: "1", definitionHash: "0".repeat(64) },
      runId: "wf_mxldnuf6_72adc390",
      status,
      inputs: {},
      timing: { startedAt: "2026-12-13T05:02:44.000Z", finishedAt: "2026-12-13T05:02:45.000Z", durationMs: 1000 },
      steps: [
        {
          id: "clip",
          operation: "video.generate",
          status: status === "completed" ? "completed" : "failed",
          jobId: "job_1",
          executionId: executed.executionId,
          receipt: stepReceipt,
          artifacts: [],
          cost: { status: "confirmed", usd: "0.00", basis: "none" },
        },
      ],
      totals: { estimatedUsd: "0.00", confirmedUsd: "0.00", committedUsd: "0.00", unknownSteps: [] },
      budget: { limit: null, reserved: "0.00", settled: "0.00", remaining: null },
    });
    const validate = workflowReceiptValidator();
    expect(validate(receipt("completed", executed)), JSON.stringify(validate.errors)).toBe(true);
    const partial = { ...executed, status: "partial", error: { code: "OUTCOME_UNMET", message: "Output does not meet the outcome contract." } };
    expect(validate(receipt("failed", partial)), JSON.stringify(validate.errors)).toBe(true);
  });
});
