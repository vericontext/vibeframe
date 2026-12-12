/**
 * `vibe policy set|show` and `vibe budget show` from the built CLI, with no
 * provider keys, no .env, and an empty config home: a policy set from rule
 * flags, from a file, or from both reads back the same through `policy show`
 * and the budget limit through `budget show`, as decimal strings; the file
 * is written owner-only; and an invalid policy (a bad flag value, a file
 * that is not JSON, an unknown rule, a bad amount) is refused with
 * POLICY_INVALID and leaves the previous policy in place.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

let cwd: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "vibe-policy-cmd-")));
  const config = join(cwd, ".config");
  mkdirSync(config);
  env = { PATH: process.env.PATH ?? "", HOME: cwd, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config };
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function run(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args, "--json"],
      { cwd, env: { ...env, ...extraEnv }, encoding: "utf-8", timeout: 60_000 },
      (_error, stdout, stderr) => resolveRun({ code: child.exitCode, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

async function data<T>(args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<T> {
  const result = await run(args, extraEnv);
  expect(result.code, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as { data: T }).data;
}

interface Shown {
  stateDir: string;
  path: string;
  configured: boolean;
  policy: Record<string, unknown> | null;
  effective: { unknownCost: string } | null;
}

let counter = 0;
function freshStateDir(): string {
  counter += 1;
  return join(cwd, `state-${counter}`);
}

describe("vibe policy set and show", { timeout: 60_000 }, () => {
  it("shows no policy on a fresh state directory and creates nothing", async () => {
    const stateDir = freshStateDir();
    const shown = await data<Shown>(["policy", "show", "--state-dir", stateDir]);
    expect(shown).toEqual({ stateDir, path: join(stateDir, "policy.json"), configured: false, policy: null, effective: null });
    expect(existsSync(stateDir)).toBe(false);
  });

  it("round-trips a policy set from rule flags, written owner-only", async () => {
    const stateDir = freshStateDir();
    const set = await data<{ path: string; policy: Record<string, unknown> }>([
      "policy", "set",
      "--allow-operations", "image.generate, media.resize",
      "--allow-providers", "mock,openai",
      "--max-spend", "10.00",
      "--approval-threshold", "1.50",
      "--max-attempts", "2",
      "--max-duration", "900",
      "--unknown-cost", "approve",
      "--local-only",
      "--state-dir", stateDir,
    ]);
    const expected = {
      allowedOperations: ["image.generate", "media.resize"],
      allowedProviders: ["mock", "openai"],
      maxSpendUsd: "10.00",
      approvalThresholdUsd: "1.50",
      maxAttempts: 2,
      maxDurationSeconds: 900,
      unknownCost: "approve",
      localOnly: true,
    };
    expect(set.policy).toEqual(expected);
    expect(set.path).toBe(join(stateDir, "policy.json"));
    expect(statSync(set.path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(set.path, "utf-8"))).toEqual(expected);

    const shown = await data<Shown>(["policy", "show", "--state-dir", stateDir]);
    expect(shown).toMatchObject({ configured: true, policy: expected, effective: { unknownCost: "approve" } });

    const budget = await data<{ budget: Record<string, unknown> }>(["budget", "show", "--state-dir", stateDir]);
    expect(budget.budget).toEqual({ limit: "10.00", reserved: "0.00", settled: "0.00", remaining: "10.00" });
  });

  it("reads the state directory from VIBEFRAME_RUNTIME_DIR when no --state-dir is given", async () => {
    const stateDir = freshStateDir();
    await data(["policy", "set", "--max-spend", "3.25"], { VIBEFRAME_RUNTIME_DIR: stateDir });
    const shown = await data<Shown>(["policy", "show"], { VIBEFRAME_RUNTIME_DIR: stateDir });
    expect(shown).toMatchObject({ stateDir, policy: { maxSpendUsd: "3.25" }, effective: { unknownCost: "deny" } });
    const budget = await data<{ budget: Record<string, unknown> }>(["budget", "show"], { VIBEFRAME_RUNTIME_DIR: stateDir });
    expect(budget.budget).toMatchObject({ limit: "3.25", remaining: "3.25" });
  });

  it("replaces the policy with a --file document, with rule flags laid over it", async () => {
    const stateDir = freshStateDir();
    await data(["policy", "set", "--max-attempts", "5", "--state-dir", stateDir]);
    const file = join(cwd, "policy-file.json");
    writeFileSync(file, JSON.stringify({ allowedProviders: ["mock"], maxSpendUsd: "1.00" }));
    const set = await data<{ policy: Record<string, unknown> }>(["policy", "set", "--file", file, "--max-spend", "2.00", "--state-dir", stateDir]);
    // The previous maxAttempts is gone: set replaces the whole policy.
    expect(set.policy).toEqual({ allowedProviders: ["mock"], maxSpendUsd: "2.00" });
    const shown = await data<Shown>(["policy", "show", "--state-dir", stateDir]);
    expect(shown.policy).toEqual({ allowedProviders: ["mock"], maxSpendUsd: "2.00" });

    // An empty document removes every rule.
    writeFileSync(file, "{}");
    const cleared = await data<{ policy: Record<string, unknown> }>(["policy", "set", "--file", file, "--state-dir", stateDir]);
    expect(cleared.policy).toEqual({});
    expect((await data<{ budget: Record<string, unknown> }>(["budget", "show", "--state-dir", stateDir])).budget).toMatchObject({ limit: null, remaining: null });
  });
});

describe("vibe policy set refuses an invalid policy with POLICY_INVALID", { timeout: 60_000 }, () => {
  let dir: string;

  beforeAll(async () => {
    dir = freshStateDir();
    await data(["policy", "set", "--max-spend", "5.00", "--state-dir", dir]);
  });

  async function expectInvalid(args: string[], issue: string | undefined): Promise<void> {
    const result = await run([...args, "--state-dir", dir]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    const error = JSON.parse(result.stderr) as { success: boolean; code: string; data?: { issues?: string[] } };
    expect(error).toMatchObject({ success: false, code: "POLICY_INVALID" });
    if (issue !== undefined) expect(error.data?.issues?.join("\n")).toContain(issue);
    // Nothing was written: the previous policy stands.
    const shown = await data<Shown>(["policy", "show", "--state-dir", dir]);
    expect(shown.policy).toEqual({ maxSpendUsd: "5.00" });
  }

  it("a non-numeric --max-attempts", async () => {
    await expectInvalid(["policy", "set", "--max-attempts", "two"], "maxAttempts");
  });

  it("a negative or over-precise amount", async () => {
    await expectInvalid(["policy", "set", "--max-spend", "-1"], "maxSpendUsd");
    await expectInvalid(["policy", "set", "--approval-threshold", "0.0000001"], "approvalThresholdUsd");
  });

  it("an unknown --unknown-cost mode and an unknown operation", async () => {
    await expectInvalid(["policy", "set", "--unknown-cost", "sometimes"], "unknownCost");
    await expectInvalid(["policy", "set", "--allow-operations", "image.upscale"], "allowedOperations");
  });

  it("a --file that is not JSON, and one with a rule the schema does not know", async () => {
    const notJson = join(cwd, "not-json.json");
    writeFileSync(notJson, "{ maxSpendUsd: 1 }");
    await expectInvalid(["policy", "set", "--file", notJson], undefined);
    await expectInvalid(["policy", "set", "--file", notJson, "--max-attempts", "3"], undefined);

    const unknownRule = join(cwd, "unknown-rule.json");
    writeFileSync(unknownRule, JSON.stringify({ maxSpendUsd: "1.00", spendForever: true }));
    await expectInvalid(["policy", "set", "--file", unknownRule], "spendForever");
  });

  it("refuses nothing to set as a usage error", async () => {
    const result = await run(["policy", "set", "--state-dir", dir]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toMatchObject({ code: "USAGE_ERROR" });
  });
});
