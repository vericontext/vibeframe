/**
 * The committed workflow definition schema: versioned and strict, it
 * accepts the definitions the validator accepts and rejects unknown fields,
 * operations outside the contract (a shell step) and unsupported versions.
 * Its operation list is the contract's plus `approval`.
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
import { validateWorkflow } from "./validate.js";

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "workflow");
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
