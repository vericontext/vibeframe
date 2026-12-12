/**
 * Failure, inspection and resume of a workflow run, on the fake provider
 * network through the runtime (only `fetch` is faked).
 *
 * A paid Grok step completes; the Runway step after it fails once at the
 * provider; the run ends failed, and inspection names the failed step with
 * its error, the completed one, and the one after it as not run. Resuming
 * (from a fresh executor call, and after a runtime restart) reruns only
 * the failed step and what follows: Grok gets no second submit, Runway
 * exactly one more, and the completed step's receipt and cost stand
 * unchanged in the final workflow receipt. A run killed mid-step in a real
 * runtime process (SIGKILL) is continued from the journal by the next one,
 * with one submit per step.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { hashFile } from "../takes/take.js";
import { countRequestLog } from "../testing/fake-provider-network.js";
import { openWorkflowHarness, until, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import { executeWorkflowInspect, executeWorkflowRun } from "./executors.js";
import type { WorkflowReceipt } from "./receipt.js";

const validate = workflowReceiptValidator();

const WORKFLOW = `
version: 1
name: boat and shore
steps:
  - id: clip
    operation: video.generate
    params:
      provider: grok
      prompt: a paper boat drifts
      duration: 5
  - id: shore
    operation: video.generate
    needs: [clip]
    params:
      provider: runway
      prompt: the boat reaches the shore
      duration: 5
  - id: card
    operation: image.generate
    needs: [shore]
    params:
      provider: mock
      prompt: the end
      output: card.png
      width: 32
      height: 18
`;

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Run the workflow until it fails at the Runway step, and check what inspection says. */
async function failOnce(harness: WorkflowHarness): Promise<{ runId: string; receipt: WorkflowReceipt }> {
  const failed = await harness.run(harness.file("boat.yaml", WORKFLOW));
  expect(failed.success).toBe(false);
  if (failed.success) throw new Error("the run should fail");
  expect(failed.failure.code).toBe("WORKFLOW_STEP_FAILED");
  expect(failed.failure.exitCode).not.toBe(0);
  expect(failed.failure.data).toMatchObject({ step: "shore", stepStatus: "failed", status: "failed" });
  const runId = failed.failure.data!.runId as string;

  const inspected = await harness.inspect(runId);
  expect(inspected.run.status).toBe("failed");
  const byId = Object.fromEntries(inspected.steps.map((step) => [step.id, step]));
  expect(byId.clip).toMatchObject({ status: "completed", jobState: "completed" });
  expect(byId.shore).toMatchObject({ status: "failed", jobState: "failed", error: { code: "PROVIDER_JOB_FAILED", stepId: "shore" } });
  expect(byId.shore.error?.message).toContain("simulated generation failed");
  expect(byId.card.status).toBe("not_run");
  expect(byId.card.jobId).toBeUndefined();
  expect(inspected.run.error).toMatchObject({ code: "WORKFLOW_STEP_FAILED", stepId: "shore" });
  expect(harness.sim.counts.grok.submits).toBe(1);
  expect(harness.sim.counts.runway.submits).toBe(1);

  const receipt = inspected.run.receipt as unknown as WorkflowReceipt;
  expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
  expect(receipt.status).toBe("failed");
  return { runId, receipt };
}

function expectResumedOnce(harness: WorkflowHarness, before: WorkflowReceipt, after: WorkflowReceipt): void {
  expect(harness.sim.counts.grok.submits).toBe(1);
  expect(harness.sim.counts.runway.submits).toBe(2);
  expect(validate(after), JSON.stringify(validate.errors)).toBe(true);
  expect(after.status).toBe("completed");
  expect(after.steps.map((step) => step.status)).toEqual(["completed", "completed", "completed"]);
  const [clipBefore] = before.steps;
  const [clipAfter, shore] = after.steps;
  // The step that had succeeded is reused as it was: same job, receipt, artifacts and cost.
  expect(clipAfter.jobId).toBe(clipBefore.jobId);
  expect(clipAfter.receipt).toEqual(clipBefore.receipt);
  expect(clipAfter.artifacts).toEqual(clipBefore.artifacts);
  expect(clipAfter.cost).toEqual(clipBefore.cost);
  expect(clipAfter.cost.status).toBe("confirmed");
  // The failed step ran again as the same job, a second attempt.
  expect(shore.jobId).toBe(before.steps[1].jobId);
  expect(harness.runtime.store.getJob(shore.jobId!)?.attempts).toBe(2);
}

describe("resuming a failed workflow run", () => {
  it("reruns only the failed step and what follows, and keeps the completed paid step", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 1 } } });
    const { runId, receipt: before } = await failOnce(h);

    const resumed = await h.run("boat.yaml", { resume: true });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.resumed).toBe(true);
    expect(resumed.reusedSteps).toEqual(["clip"]);
    expect(resumed.run.id).toBe(runId);
    expectResumedOnce(h, before, resumed.receipt!);

    // Resuming a completed run returns its receipt and sends nothing.
    const again = await h.run("boat.yaml", { resume: true, runId });
    if (!again.success) throw new Error(again.failure.error);
    expect(again.resumed).toBe(false);
    expect(again.reusedSteps).toBeUndefined();
    expect(again.receipt).toEqual(resumed.receipt);
    expect(h.sim.counts.grok.submits + h.sim.counts.runway.submits).toBe(3);
  });

  it("runs what an agent resumes under the agent's limits: a run started at the CLI and resumed via mcp continues as mcp, and still reuses its completed step", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 1 } } });
    const { runId } = await failOnce(h);
    expect(h.runtime.store.getWorkflowRun(runId)?.via).toBe("cli");

    const resumed = await h.run("boat.yaml", { resume: true, via: "mcp" });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.reusedSteps).toEqual(["clip"]);
    const run = h.runtime.store.getWorkflowRun(runId);
    expect(run?.via).toBe("mcp");
    const card = run?.steps.card.jobId;
    expect(card && h.runtime.store.getJob(card)?.request.via).toBe("mcp");
    expect(h.sim.counts.grok.submits).toBe(1);

    // A CLI resume never loosens a run an agent has touched.
    const again = await h.run("boat.yaml", { resume: true, runId });
    if (!again.success) throw new Error(again.failure.error);
    expect(h.runtime.store.getWorkflowRun(runId)?.via).toBe("mcp");
  });

  it("still reuses the completed paid step when a run that changed caller fails again and is resumed once more", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 2 } } });
    await failOnce(h);
    const second = await h.run("boat.yaml", { resume: true, via: "mcp" });
    expect(second.success).toBe(false);
    const third = await h.run("boat.yaml", { resume: true });
    if (!third.success) throw new Error(`${third.failure.code}: ${third.failure.error}`);
    expect(third.reusedSteps).toEqual(["clip"]);
    expect(h.sim.counts.grok.submits).toBe(1);
    expect(h.sim.counts.runway.submits).toBe(3);
  });

  it("reuses the completed steps after a runtime restart, from a fresh executor call", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 1 } } });
    const { runId, receipt: before } = await failOnce(h);
    await h.restart();
    expect(h.runtime.workflowRecovery.runs).toEqual([]);

    const resumed = await executeWorkflowRun({ file: "boat.yaml", cwd: h.cwd, via: "cli", stateDir: h.stateDir, resume: true, runId, waitPollMs: 10, waitTimeoutMs: 20_000 });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.reusedSteps).toEqual(["clip"]);
    expectResumedOnce(h, before, resumed.receipt!);
  });

  it("refuses to resume when a completed step's output changed, and sends nothing", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 1 } } });
    const { runId, receipt } = await failOnce(h);
    writeFileSync(receipt.steps[0].artifacts[0].path, "changed");

    const refused = await h.run("boat.yaml", { resume: true });
    expect(refused.success).toBe(false);
    if (refused.success) return;
    expect(refused.failure.code).toBe("WORKFLOW_OUTPUT_CHANGED");
    expect(refused.failure.data).toMatchObject({ step: "clip" });
    expect(h.record(runId).status).toBe("failed");
    expect(h.sim.counts.grok.submits + h.sim.counts.runway.submits).toBe(2);
  });

  it("runs a step whose request changed as a new job, with what follows it", async () => {
    h = await openWorkflowHarness({ simulate: { failFirst: { runway: 1 } } });
    const { receipt: before } = await failOnce(h);
    h.file("boat.yaml", WORKFLOW.replace("a paper boat drifts", "a paper boat drifts at night"));

    const resumed = await h.run("boat.yaml", { resume: true });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.reusedSteps).toEqual([]);
    const [clip, shore] = resumed.receipt!.steps;
    expect(clip.jobId).not.toBe(before.steps[0].jobId);
    expect(h.record(resumed.run.id).steps.clip.supersededJobIds).toEqual([before.steps[0].jobId]);
    const inspected = await h.inspect(resumed.run.id);
    expect(inspected.steps.find((step) => step.id === "clip")?.supersededJobIds).toEqual([before.steps[0].jobId]);
    expect(inspected.steps.find((step) => step.id === "card")?.supersededJobIds).toBeUndefined();
    expect(shore.jobId).not.toBe(before.steps[1].jobId);
    expect(h.sim.counts.grok.submits).toBe(2);
    expect(h.sim.counts.runway.submits).toBe(2);
  });
});

// ── an input file changed in place ─────────────────────────────────────────

const FROM_PHOTO = `
version: 1
name: from photo
inputs:
  photo:
    type: image
steps:
  - id: clip
    operation: video.generate
    params:
      provider: mock
      prompt: the photo comes alive
      image: \${{ inputs.photo }}
      duration: 1
      output: clip.mp4
  - id: final
    operation: media.transcode
    params:
      input: \${{ steps.clip.output }}
      output: final.mp4
`;

/** Write a small solid-colour PNG with FFmpeg. */
function solidPng(path: string, color: string): void {
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=64x36`, "-frames:v", "1", path]);
}

describe.skipIf(!ffmpegToolsAvailable())("resuming after an input file changed in place", () => {
  it("runs the step that read the file again as a new job, with what follows it, instead of reusing its stale output", async () => {
    h = await openWorkflowHarness();
    const photo = join(h.cwd, "photo.png");
    solidPng(photo, "red");
    // The final step fails: its output already exists.
    writeFileSync(join(h.cwd, "final.mp4"), "in the way");
    const failed = await h.run(h.file("photo.yaml", FROM_PHOTO), { inputs: { photo: "photo.png" } });
    expect(failed.success).toBe(false);
    if (failed.success) return;
    const runId = failed.failure.data!.runId as string;
    const before = h.record(runId);
    expect(before.steps.clip.status).toBe("completed");
    expect(before.steps.clip.inputHashes).toEqual({ image: (await hashFile(photo)).sha256 });
    expect(before.steps.final.status).toBe("failed");
    const staleClip = before.steps.clip.jobId!;

    solidPng(photo, "green");
    renameSync(join(h.cwd, "final.mp4"), join(h.cwd, "moved.mp4"));
    const green = (await hashFile(photo)).sha256;

    // The clip runs again rather than being reused: it will not overwrite the stale clip.mp4, so the run fails instead of finishing on it.
    const blocked = await h.run("photo.yaml", { resume: true, inputs: { photo: "photo.png" } });
    expect(blocked.success).toBe(false);
    if (blocked.success) return;
    expect(blocked.failure.data).toMatchObject({ step: "clip", status: "failed" });
    expect(h.record(runId).steps.clip.supersededJobIds).toEqual([staleClip]);

    renameSync(join(h.cwd, "clip.mp4"), join(h.cwd, "stale-clip.mp4"));
    const resumed = await h.run("photo.yaml", { resume: true, inputs: { photo: "photo.png" } });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.resumed).toBe(true);
    expect(resumed.run.id).toBe(runId);
    expect(resumed.receipt?.status).toBe("completed");
    expect(validate(resumed.receipt), JSON.stringify(validate.errors)).toBe(true);
    const after = h.record(runId);
    // The clip was made again from the green photo, under a new job; the stale one is kept as superseded.
    expect(after.steps.clip.jobId).not.toBe(staleClip);
    expect(after.steps.clip.supersededJobIds).toEqual([staleClip]);
    expect(after.steps.clip.inputHashes).toEqual({ image: green });
    const clip = resumed.receipt!.steps.find((step) => step.id === "clip")!;
    expect(clip.receipt?.inputs[0].hash.value).toBe(green);
    // The final step read the new clip, not the stale one.
    const final = resumed.receipt!.steps.find((step) => step.id === "final")!;
    expect(final.receipt?.inputs[0].hash.value).toBe(clip.artifacts[0].sha256);
    expect(after.steps.final.jobId).toBeDefined();
    expect(after.steps.final.jobId).not.toBe(before.steps.final.jobId);
  });

  it("reuses the completed step when the input file is unchanged", async () => {
    h = await openWorkflowHarness();
    solidPng(join(h.cwd, "photo.png"), "red");
    writeFileSync(join(h.cwd, "final.mp4"), "in the way");
    const failed = await h.run(h.file("photo.yaml", FROM_PHOTO), { inputs: { photo: "photo.png" } });
    if (failed.success) throw new Error("the run should fail");
    const runId = failed.failure.data!.runId as string;
    const clipJob = h.record(runId).steps.clip.jobId;
    rmSync(join(h.cwd, "final.mp4"));

    const resumed = await h.run("photo.yaml", { resume: true, inputs: { photo: "photo.png" } });
    if (!resumed.success) throw new Error(`${resumed.failure.code}: ${resumed.failure.error}`);
    expect(resumed.receipt?.status).toBe("completed");
    expect(h.record(runId).steps.clip.jobId).toBe(clipJob);
    expect(h.record(runId).steps.clip.supersededJobIds).toBeUndefined();
  });
});

// ── a real runtime process, killed mid-run ─────────────────────────────────

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(here, "../testing/runtime-fixture.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

describe("a workflow run in a runtime process killed with SIGKILL", () => {
  const children = new Set<ChildProcess>();
  let root: string | undefined;

  afterEach(async () => {
    await Promise.all([...children].map((child) => kill(child)));
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });

  function kill(child: ChildProcess): Promise<void> {
    children.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((done) => {
      child.once("exit", () => done());
      child.kill("SIGKILL");
    });
  }

  function startFixture(dir: string, env: NodeJS.ProcessEnv): Promise<{ child: ChildProcess; pid: number }> {
    const child = spawn(
      process.execPath,
      ["--import", TSX, FIXTURE, "--state-dir", join(dir, "state"), "--request-log", join(dir, "requests.jsonl"), "--gate-file", join(dir, "gate"), "--poll-interval", "50"],
      { cwd: join(dir, "work"), env, stdio: ["ignore", "pipe", "pipe"] },
    );
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    return new Promise((ready, reject) => {
      const timer = setTimeout(() => reject(new Error(`the runtime fixture was not ready; stderr: ${stderr}`)), 20_000);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (!stdout.includes("\n")) return;
        clearTimeout(timer);
        ready({ child, pid: (JSON.parse(stdout.slice(0, stdout.indexOf("\n"))) as { pid: number }).pid });
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`the runtime fixture exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
      });
    });
  }

  it("continues the run from the journal after a restart, with one submit per step", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "vibe-workflow-kill-")));
    root = dir;
    const cwd = join(dir, "work");
    const stateDir = join(dir, "state");
    const config = join(dir, ".config");
    mkdirSync(cwd);
    mkdirSync(config);
    const env = { PATH: process.env.PATH ?? "", HOME: dir, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config, VIBE_TAKES: "off" };
    writeFileSync(join(cwd, "boat.yaml"), WORKFLOW);

    const first = await startFixture(dir, env);
    const started = await executeWorkflowRun({ file: "boat.yaml", cwd, via: "cli", stateDir, wait: false });
    if (!started.success) throw new Error(`${started.failure.code}: ${started.failure.error}`);
    const runId = started.run.id;
    // The Grok step is held at the provider (no gate file yet) under a stored job id.
    await until(async () => {
      const seen = await executeWorkflowInspect({ stateDir, runId });
      return seen.success && seen.steps[0].jobState === "waiting_external";
    }, "the first step to wait on the provider", 20_000);

    await kill(first.child);
    const second = await startFixture(dir, env);
    expect(second.pid).not.toBe(first.pid);
    writeFileSync(join(dir, "gate"), "open\n");

    const done = await until(async () => {
      const seen = await executeWorkflowInspect({ stateDir, runId });
      return seen.success && seen.run.status === "completed" ? seen : undefined;
    }, "the run to complete after the restart", 30_000);
    expect(done.steps.map((step) => step.status)).toEqual(["completed", "completed", "completed"]);

    // A fresh client resuming the run finds it completed and sends nothing.
    const resumed = await executeWorkflowRun({ file: "boat.yaml", cwd, via: "cli", stateDir, resume: true });
    if (!resumed.success) throw new Error(resumed.failure.error);
    expect(resumed.resumed).toBe(false);
    expect(validate(resumed.receipt), JSON.stringify(validate.errors)).toBe(true);

    const counts = countRequestLog(join(dir, "requests.jsonl"));
    expect(counts.grok.submits).toBe(1);
    expect(counts.runway.submits).toBe(1);
  }, 90_000);
});
