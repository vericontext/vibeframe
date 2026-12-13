/**
 * The workflow MCP tools through the dispatcher: workflow_validate and
 * workflow_estimate answer for a file in the workspace with no runtime and
 * refuse one outside it, workflow_run is RUNTIME_NOT_RUNNING with no
 * runtime and runs a mock workflow on an in-process one, workflow_inspect
 * sees only runs started from the workspace, the legacy `run` tool points
 * a workflow file at workflow_run, and no tool approves a workflow.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRuntime, type RuntimeHandle } from "../../runtime/runtime.js";
import { buildMcpDispatcher } from "../adapters/mcp.js";
import { manifest } from "./index.js";

let root: string;
let cwd: string;
let stateDir: string;
let runtime: RuntimeHandle | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workflow-mcp-")));
  cwd = join(root, "work");
  stateDir = join(root, "state");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The tools take no state directory: they use the configured one.
  vi.stubEnv("VIBEFRAME_RUNTIME_DIR", stateDir);
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const dispatch = buildMcpDispatcher(manifest);
  const response = await dispatch(name, args);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

const STILLS = `
version: 1
name: two stills
inputs:
  subject:
    type: string
    default: a paper boat
steps:
  - id: first
    operation: image.generate
    params: { provider: mock, prompt: "\${{ inputs.subject }}", width: 32, height: 18, output: first.png }
  - id: second
    operation: image.generate
    needs: [first]
    params: { provider: mock, prompt: "after \${{ inputs.subject }}", width: 32, height: 18, output: second.png }
`;

describe("the workflow tools in the manifest", () => {
  it("are validate, estimate, inspect and run, and none of them (nor any tool) approves a workflow", () => {
    const names = manifest.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["workflow_validate", "workflow_estimate", "workflow_inspect", "workflow_run"]));
    expect(names.filter((name) => name.startsWith("workflow_")).sort()).toEqual(["workflow_estimate", "workflow_inspect", "workflow_run", "workflow_validate"]);
    expect(names.filter((name) => /approve/.test(name))).toEqual([]);
    expect(names.filter((name) => /workflow.*approv|approv.*workflow/i.test(name))).toEqual([]);
    const byName = Object.fromEntries(manifest.map((tool) => [tool.name, tool]));
    expect(byName.workflow_validate.cost).toBe("free");
    expect(byName.workflow_estimate.cost).toBe("free");
    expect(byName.workflow_inspect.cost).toBe("free");
    // No tool takes a state directory: the agent uses the one the user configured.
    for (const name of ["workflow_validate", "workflow_estimate", "workflow_inspect", "workflow_run"]) {
      expect(Object.keys((byName[name].schema as unknown as { shape: Record<string, unknown> }).shape)).not.toContain("stateDir");
    }
  });
});

describe("workflow_validate and workflow_estimate with no runtime", () => {
  it("validate a workspace file and price it at zero, writing nothing", async () => {
    writeFileSync(join(cwd, "stills.yaml"), STILLS);
    const validated = await call("workflow_validate", { file: "stills.yaml", inputs: { subject: "a kite" } });
    expect(validated).toMatchObject({ success: true, valid: true, name: "two stills", inputs: { subject: "a kite" } });
    expect((validated.plan as { groups: string[][] }).groups).toEqual([["first"], ["second"]]);

    const estimated = await call("workflow_estimate", { file: "stills.yaml" });
    expect(estimated.success).toBe(true);
    expect(estimated.estimate).toMatchObject({ totalUsd: "0.00", lowerBound: false, unknownSteps: [] });
    expect(readdirSync(cwd)).toEqual(["stills.yaml"]);
    expect(existsSync(stateDir)).toBe(false);
  });

  it("validate a definition given as an object, and refuse a cycle with its code and step", async () => {
    const cycle = {
      version: 1,
      name: "cycle",
      steps: [
        { id: "a", operation: "approval", needs: ["b"] },
        { id: "b", operation: "approval", needs: ["a"] },
      ],
    };
    const refused = await call("workflow_validate", { definition: cycle });
    expect(refused).toMatchObject({ success: false,  code: "WORKFLOW_CYCLE", data: { step: "a" } });
  });

  it("refuse a workflow file outside the workspace", async () => {
    writeFileSync(join(root, "outside.yaml"), STILLS);
    const refused = await call("workflow_validate", { file: "../outside.yaml" });
    expect(refused).toMatchObject({ success: false,  code: "WORKFLOW_PATH_OUTSIDE_ROOT" });
  });
});

describe("workflow_run and workflow_inspect", () => {
  it("fail with RUNTIME_NOT_RUNNING when no runtime runs, starting nothing", async () => {
    writeFileSync(join(cwd, "stills.yaml"), STILLS);
    const result = await call("workflow_run", { file: "stills.yaml" });
    expect(result).toMatchObject({ success: false,  code: "RUNTIME_NOT_RUNNING" });
    expect(existsSync(join(cwd, "first.png"))).toBe(false);
  });

  it("run a mock workflow to the end on a running runtime, then inspect it", async () => {
    runtime = await startRuntime({ stateDir, pollIntervalMs: 20 });
    writeFileSync(join(cwd, "stills.yaml"), STILLS);
    const result = await call("workflow_run", { file: "stills.yaml", wait: true });
    expect(result).toMatchObject({ success: true, status: "completed", resumed: false });
    const receipt = result.receipt as { status: string; steps: Array<{ id: string; status: string; artifacts: Array<{ path: string; sha256: string }> }> };
    expect(receipt.status).toBe("completed");
    expect(receipt.steps.map((step) => [step.id, step.status])).toEqual([
      ["first", "completed"],
      ["second", "completed"],
    ]);
    expect(receipt.steps[0].artifacts[0]).toMatchObject({ path: join(cwd, "first.png"), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const inspected = await call("workflow_inspect", { runId: result.runId });
    expect(inspected).toMatchObject({ success: true, runtimeRunning: true });
    expect((inspected.run as { status: string }).status).toBe("completed");
    expect((inspected.steps as Array<{ id: string; jobId?: string }>).every((step) => typeof step.jobId === "string")).toBe(true);

    // A run started from another directory is not this workspace's.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    vi.mocked(process.cwd).mockReturnValue(elsewhere);
    const hidden = await call("workflow_inspect", { runId: result.runId });
    expect(hidden).toMatchObject({ success: false,  code: "WORKFLOW_RUN_NOT_FOUND" });
  });

  it("refuse runId without resume", async () => {
    const result = await call("workflow_run", { file: "stills.yaml", runId: "wf_x" });
    expect(result).toMatchObject({ success: false,  code: "USAGE_ERROR" });
  });
});

describe("the legacy run tool", () => {
  it("points a workflow file at workflow_run with a structured error and runs nothing", async () => {
    writeFileSync(join(cwd, "stills.yaml"), STILLS);
    const result = await call("run", { pipelinePath: "stills.yaml", dryRun: true });
    expect(result).toMatchObject({ success: false,  code: "USAGE_ERROR", data: { tool: "workflow_run" } });
    expect(String(result.suggestion)).toContain("workflow_run");
    expect(readdirSync(cwd)).toEqual(["stills.yaml"]);
  });

  it("refuses a file that mixes workflow and legacy steps", async () => {
    const result = await call("run", {
      pipelineYaml: "name: mixed\nsteps:\n  - id: a\n    action: edit-fade\n  - id: b\n    operation: media.inspect\n",
    });
    expect(result).toMatchObject({ success: false,  code: "WORKFLOW_MIXED_FORMAT" });
  });
});
