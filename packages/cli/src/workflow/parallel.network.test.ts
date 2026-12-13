/**
 * Bounded parallel and sequential workflow steps, through the runtime.
 *
 * Three independent mock image steps fan in to a fourth. Every step job is
 * held as it starts running (the engine's `beforeRun` hook), and the hook
 * counts, from the job store, how many of the run's step jobs are active
 * at that moment. With parallelism 1 at most one runs and the next starts
 * only after it finished; with parallelism 2 two overlap and never three.
 * The fan-in step starts only after the three it reads completed, and every
 * step's job id resolves in the job store, as `vibe job inspect` shows it.
 */

import { afterEach, describe, expect, it } from "vitest";

import { ACTIVE_STATES } from "../jobs/states.js";
import type { Job } from "../jobs/store.js";
import { executeJobInspect } from "../runtime/executors.js";
import { openWorkflowHarness, until, type WorkflowHarness } from "../testing/workflow-harness.js";

function still(id: string): string {
  return `
  - id: ${id}
    operation: image.generate
    params:
      provider: mock
      prompt: still ${id}
      output: ${id}.png
      width: 32
      height: 18`;
}

function workflow(parallelism: number): string {
  return `
version: 1
name: fan in
parallelism: ${parallelism}
steps:${still("one")}${still("two")}${still("three")}
  - id: join
    operation: image.generate
    needs: [one, two, three]
    params:
      provider: mock
      prompt: all three
      output: join.png
      width: 32
      height: 18
`;
}

let h: WorkflowHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

interface Observed {
  /** The most step jobs of the run active at once, seen as each started. */
  maxActive: number;
  /** For each step as it started, the states of the jobs of the steps it needs. */
  depsAtStart: Map<string, string[]>;
}

/** Run the fan-in workflow with every step held as it starts, releasing held steps only once the orchestrator has had its pass. */
async function runHeld(parallelism: number): Promise<{ observed: Observed; runId: string }> {
  const observed: Observed = { maxActive: 0, depsAtStart: new Map() };
  const held = new Map<string, () => void>();
  h = await openWorkflowHarness({
    concurrency: 4,
    // The steps are mock (local) jobs: the local limit must not be what bounds them here, the workflow's parallelism is.
    localConcurrency: 4,
    hooks: {
      beforeRun: (job: Job) => {
        // `h` is set by the time a step starts: the runtime starts no job before the run below.
        const store = h!.runtime.store;
        const runJobs = store.listJobs().filter((other) => other.workflow?.runId === job.workflow?.runId);
        observed.maxActive = Math.max(observed.maxActive, runJobs.filter((other) => ACTIVE_STATES.includes(other.state)).length);
        if (job.workflow?.stepId === "join") {
          observed.depsAtStart.set(
            "join",
            runJobs.filter((other) => other.id !== job.id).map((other) => other.state),
          );
        }
        return new Promise<void>((release) => held.set(job.id, release));
      },
    },
  });
  const started = await h.run(h.file("fan.yaml", workflow(parallelism)), { wait: false });
  if (!started.success) throw new Error(`${started.failure.code}: ${started.failure.error}`);
  const runId = started.run.id;
  for (;;) {
    const ended = h.record(runId).status === "completed";
    if (ended) break;
    await until(() => held.size > 0 || h!.record(runId).status === "completed", "a step to start or the run to end");
    if (held.size === 0) continue;
    // Let the orchestrator decide everything it can while these are held, then release them.
    await h.runtime.orchestrator.advance();
    if (parallelism > 1) {
      // Fill the slots before releasing: independent steps must overlap.
      await until(() => held.size >= Math.min(parallelism, remainingIndependent(h!, runId)) || undefined, "the parallel steps to start");
      await h.runtime.orchestrator.advance();
    }
    for (const [id, release] of [...held]) {
      held.delete(id);
      release();
    }
  }
  return { observed, runId };
}

/** How many of the three independent steps have not finished yet. */
function remainingIndependent(harness: WorkflowHarness, runId: string): number {
  const run = harness.record(runId);
  const open = ["one", "two", "three"].filter((id) => run.steps[id].status !== "completed").length;
  return open > 0 ? open : 1;
}

async function expectJobsResolve(harness: WorkflowHarness, runId: string): Promise<void> {
  const run = harness.record(runId);
  for (const [stepId, state] of Object.entries(run.steps)) {
    expect(state.jobId, stepId).toBeTruthy();
    const inspected = await executeJobInspect({ stateDir: harness.stateDir, id: state.jobId! });
    if (!inspected.success) throw new Error(inspected.failure.error);
    expect(inspected.job.state).toBe("completed");
    expect(inspected.job.workflow).toEqual({ runId, stepId });
  }
}

describe("workflow parallelism", () => {
  it("runs one step at a time with parallelism 1, and the fan-in step after the three it needs", async () => {
    const { observed, runId } = await runHeld(1);
    expect(observed.maxActive).toBe(1);
    expect(observed.depsAtStart.get("join")).toEqual(["completed", "completed", "completed"]);
    await expectJobsResolve(h!, runId);
  });

  it("overlaps independent steps with parallelism 2, never more than two", async () => {
    const { observed, runId } = await runHeld(2);
    expect(observed.maxActive).toBe(2);
    expect(observed.depsAtStart.get("join")).toEqual(["completed", "completed", "completed"]);
    await expectJobsResolve(h!, runId);
    const jobs = Object.values(h!.record(runId).steps).map((state) => h!.runtime.store.getJob(state.jobId!)!);
    // The fan-in job was created only after the three it reads had completed.
    const join = jobs.find((job) => job.workflow?.stepId === "join")!;
    const completedAt = jobs.filter((job) => job !== join).map((job) => job.history.find((entry) => entry.to === "completed")!.at);
    for (const at of completedAt) expect(join.createdAt >= at).toBe(true);
  });
});
