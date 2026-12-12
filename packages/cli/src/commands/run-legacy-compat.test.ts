/**
 * `vibe run` keeps running legacy `action:` pipelines down the legacy path.
 *
 * The pipeline examples in docs/recipes.md and the vibe-pipeline skill are
 * read as legacy pipelines, load and dry-run. From the built CLI, with no
 * key in reach: a legacy pipeline that carries `version: 1` dry-runs with
 * the same legacy output as without it; the workflow-only options are a
 * usage error on a legacy file, and the legacy-only options on a workflow
 * file; a missing file keeps its legacy error; and a file that mixes
 * `action:` and `operation:` steps is WORKFLOW_MIXED_FORMAT.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { executePipeline, loadPipeline } from "../pipeline/index.js";
import { loadWorkflow } from "../workflow/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");
const REPO = resolve(here, "..", "..", "..", "..");
const DOCS = [join(REPO, "docs", "recipes.md"), join(REPO, ".agents", "skills", "vibe-pipeline", "SKILL.md")];

let root: string;
let cwd: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-run-legacy-")));
  cwd = join(root, "work");
  const config = join(root, ".config");
  mkdirSync(cwd);
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[]): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf-8", timeout: 90_000 }, (_error, stdout, stderr) =>
      resolveRun({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

/** The ```yaml blocks of a Markdown file that are legacy pipelines (their steps name an action). */
function legacyBlocks(path: string): string[] {
  const text = readFileSync(path, "utf-8");
  return [...text.matchAll(/```ya?ml\n([\s\S]*?)```/g)].map((match) => match[1]).filter((block) => /^\s*action:/m.test(block));
}

describe("the pipeline examples in the docs", () => {
  it("are legacy pipelines that load and dry-run", async () => {
    const blocks = DOCS.flatMap((path) => legacyBlocks(path).map((block, index) => ({ name: `${path.split("/").slice(-2).join("/")}#${index}`, block })));
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const [index, { name, block }] of blocks.entries()) {
      const file = join(cwd, `doc-${index}.yaml`);
      writeFileSync(file, block);
      const detected = await loadWorkflow(file);
      expect(detected, name).toMatchObject({ ok: true, format: "legacy" });
      const manifest = await loadPipeline(file);
      const result = await executePipeline(manifest, { dryRun: true, outputDir: join(root, "out") });
      expect(result.success, `${name}: ${result.error ?? ""}`).toBe(true);
      expect(result.steps.map((step) => step.id), name).toEqual(manifest.steps.map((step) => step.id));
    }
  });
});

const LEGACY = `name: legacy
steps:
  - id: fade
    action: edit-fade
    input: clip.mp4
    output: faded.mp4
  - id: grade
    action: edit-grade
    input: $fade.output
    preset: cinematic-warm
    output: graded.mp4
`;

const WORKFLOW = `version: 1
name: workflow
steps:
  - id: still
    operation: image.generate
    params: { provider: mock, prompt: "a boat", width: 8, height: 8, output: still.png }
`;

describe("vibe run from the built CLI", () => {
  it("keeps legacy pipelines, their errors and option rules, and refuses mixed files", async () => {
    writeFileSync(join(cwd, "legacy.yaml"), LEGACY);
    writeFileSync(join(cwd, "legacy-v1.yaml"), `version: 1\n${LEGACY}`);
    writeFileSync(join(cwd, "workflow.yaml"), WORKFLOW);
    writeFileSync(join(cwd, "mixed.yaml"), `${LEGACY}  - id: still\n    operation: image.generate\n    params: { provider: mock, prompt: x, output: s.png }\n`);

    const [plain, versioned, withInput, withRunId, missing, mixed, budgetOnWorkflow] = await Promise.all([
      cli(["run", "legacy.yaml", "--dry-run", "--json"]),
      cli(["run", "legacy-v1.yaml", "--dry-run", "--json"]),
      cli(["run", "legacy.yaml", "--dry-run", "--json", "--input", "prompt=x"]),
      cli(["run", "legacy.yaml", "--resume", "--json", "--run-id", "wf_x", "--state-dir", join(root, "state")]),
      cli(["run", "missing.yaml", "--json"]),
      cli(["run", "mixed.yaml", "--dry-run", "--json"]),
      cli(["run", "workflow.yaml", "--dry-run", "--json", "--budget-usd", "5"]),
    ]);

    // A legacy pipeline dry-runs down the legacy path, the same with or without a version.
    for (const result of [plain, versioned]) {
      expect(result.code, result.stderr).toBe(0);
      const envelope = JSON.parse(result.stdout) as { command: string; dryRun: boolean; data: Record<string, unknown> };
      expect(envelope).toMatchObject({ command: "run", dryRun: true, data: { name: "legacy", totalSteps: 2 } });
      expect(envelope.data.format).toBeUndefined();
      expect(envelope.data.steps).toEqual([
        { id: "fade", action: "edit-fade" },
        { id: "grade", action: "edit-grade", estimatedCost: expect.any(String) },
      ]);
    }
    const dataOf = (result: Run) => (JSON.parse(result.stdout) as { data: unknown }).data;
    expect(dataOf(versioned)).toEqual(dataOf(plain));

    // Workflow-only options are a usage error on a legacy file.
    for (const [result, flag] of [
      [withInput, "--input"],
      [withRunId, "--run-id"],
    ] as const) {
      expect(result.code, flag).toBe(2);
      const error = JSON.parse(result.stderr) as { code: string; error: string };
      expect(error.code).toBe("USAGE_ERROR");
      expect(error.error).toContain(flag);
    }

    // A missing file keeps its legacy error.
    expect(missing.code).toBe(2);
    expect((JSON.parse(missing.stderr) as { error: string }).error).toBe(`Pipeline file not found: ${join(cwd, "missing.yaml")}`);

    // A mixed file is refused; a legacy-only option on a workflow file is a usage error.
    expect(mixed.code).toBe(2);
    expect(JSON.parse(mixed.stderr)).toMatchObject({ code: "WORKFLOW_MIXED_FORMAT" });
    expect(budgetOnWorkflow.code).toBe(2);
    expect(JSON.parse(budgetOnWorkflow.stderr)).toMatchObject({ code: "USAGE_ERROR" });
    expect((JSON.parse(budgetOnWorkflow.stderr) as { error: string }).error).toContain("--budget-usd");

    // The refused workflow and mixed files wrote nothing.
    expect(existsSync(join(cwd, "still.png"))).toBe(false);
    expect(existsSync(join(cwd, "s.png"))).toBe(false);
  }, 120_000);
});
