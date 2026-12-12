/**
 * The plan of a workflow with a fan-out and a fan-in: each step's
 * dependencies come from its references, its condition and `needs`, and the
 * groups are topological levels whose steps can run in parallel.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { planWorkflow } from "./plan.js";
import { validateWorkflow, type WorkflowContext } from "./validate.js";

let root: string;
let ctx: WorkflowContext;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-workflow-plan-"));
  mkdirSync(join(root, "project"));
  ctx = { cwd: join(root, "project"), via: "cli", stateDir: join(root, "state") };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** still fans out to small and thumb; review fans them back in; clip waits for review and reads small. probe is independent. */
const FAN_OUT_FAN_IN = {
  version: 1,
  name: "fan out, fan in",
  parallelism: 3,
  inputs: { prompt: { type: "string", default: "a lighthouse" }, probe: { type: "boolean", default: false } },
  steps: [
    { id: "still", operation: "image.generate", params: { provider: "mock", prompt: "${{ inputs.prompt }}", output: "still.png", width: 64, height: 36 } },
    { id: "probe", operation: "media.inspect", params: { input: "reference.mp4" }, when: { ref: "inputs.probe", equals: true } },
    { id: "small", operation: "media.resize", params: { input: "${{ steps.still.output }}", width: 32, height: 18, output: "small.png" } },
    { id: "thumb", operation: "media.thumbnail", params: { input: "${{ steps.still.output }}", width: 16, height: 16, output: "thumb.png" } },
    { id: "review", operation: "approval", needs: ["thumb", "small"] },
    { id: "clip", operation: "video.generate", params: { provider: "mock", prompt: "${{ inputs.prompt }}", image: "${{ steps.small.output }}", output: "clip.mp4" }, needs: ["review"] },
  ],
};

describe("planWorkflow", () => {
  it("lists each step's dependencies and groups the steps into levels that can run in parallel", async () => {
    const result = await validateWorkflow(FAN_OUT_FAN_IN, {}, ctx);
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    const plan = planWorkflow(result.validated.workflow);
    expect(plan).toEqual({
      name: "fan out, fan in",
      parallelism: 3,
      steps: [
        { id: "still", operation: "image.generate", dependsOn: [] },
        { id: "probe", operation: "media.inspect", dependsOn: [] },
        { id: "small", operation: "media.resize", dependsOn: ["still"] },
        { id: "thumb", operation: "media.thumbnail", dependsOn: ["still"] },
        { id: "review", operation: "approval", dependsOn: ["small", "thumb"] },
        { id: "clip", operation: "video.generate", dependsOn: ["small", "review"] },
      ],
      groups: [["still", "probe"], ["small", "thumb"], ["review"], ["clip"]],
    });
  });

  it("puts every step after all of its dependencies", async () => {
    const result = await validateWorkflow(FAN_OUT_FAN_IN, {}, ctx);
    if (!result.ok) throw new Error(result.failure.error);
    const plan = planWorkflow(result.validated.workflow);
    const group = new Map(plan.groups.flatMap((ids, level) => ids.map((id) => [id, level] as const)));
    for (const step of plan.steps) {
      for (const dep of step.dependsOn) expect(group.get(dep)).toBeLessThan(group.get(step.id) as number);
    }
  });

  it("counts a condition on a step's status or result as a dependency", async () => {
    const definition = {
      version: 1,
      name: "conditional",
      steps: [
        { id: "probe", operation: "media.inspect", params: { input: "reference.mp4" } },
        { id: "small", operation: "media.resize", params: { input: "reference.mp4", width: 8, height: 8, output: "s.mp4" }, when: { ref: "steps.probe.result.format.format_name", notEquals: "gif" } },
      ],
    };
    const result = await validateWorkflow(definition, {}, ctx);
    if (!result.ok) throw new Error(result.failure.error);
    expect(planWorkflow(result.validated.workflow).groups).toEqual([["probe"], ["small"]]);
  });
});
