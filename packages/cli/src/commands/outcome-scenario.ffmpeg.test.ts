/**
 * The specification's section 43 scenario, end to end on the mock
 * providers and local FFmpeg (no key, nothing billed), once through the
 * CLI path and once through the HTTP API, with the committed example
 * docs/examples/workflows/outcome-image-to-video.yaml:
 *
 * 1. the capabilities are discovered (`vibe capability list`, `GET
 *    /v1/capabilities`);
 * 2. an image.generate with explicit requirements and a maximum budget
 *    (outcome.maxSpendUsd, and routing's maxCostUsd) names no provider, so
 *    routing chooses one (the mock, by preference: the built-in mock runs
 *    only when a request names or prefers it); it is validated (`vibe
 *    operation validate`, `POST /v1/operations/validate`), routed, and
 *    submitted as a durable job
 *    (`vibe job submit`, `POST /v1/jobs`);
 * 3. the submitting client is gone before the job runs (the runtime holds
 *    the job until the submit call has returned), and a fresh client reads
 *    the result (`vibe job inspect`, `GET /v1/jobs/{id}` and its receipt);
 * 4. the image is validated: its receipt records the provider, the
 *    operation, the attempts, the cost, the artifacts and the four
 *    verdicts with their evidence;
 * 5. the workflow (`vibe workflow validate` and `vibe run`, `POST
 *    /v1/workflows/validate` and `/execute`) makes a still, a video from it
 *    validated against its duration and format requirements, and a final
 *    output with the existing FFmpeg transcode, and returns the validated
 *    artifacts and the receipts.
 *
 * Every run completes with every verdict passed, and the receipts of the
 * two surfaces are deep-equal after normalizing ids, timestamps,
 * durations, absolute paths, the runtime id and the submitting surface.
 */

import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "./_shared/ffmpeg-gate.js";
import { listCapabilities } from "../execution/capabilities.js";
import type { Receipt } from "../execution/contract.js";
import { validateOperation } from "../execution/execute.js";
import type { OutcomeContract } from "../execution/outcome.js";
import type { RoutingRequest } from "../execution/routing.js";
import type { Job } from "../jobs/store.js";
import type { WorkflowRunRecord } from "../jobs/workflow-runs.js";
import { executeJobInspect, executeJobSubmit } from "../runtime/executors.js";
import { hashFile } from "../takes/take.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { openWorkflowHarness, until, workflowReceiptValidator, type WorkflowHarness } from "../testing/workflow-harness.js";
import { executeWorkflowRun, executeWorkflowValidate, type WorkflowReceipt } from "../workflow/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const EXAMPLE = resolve(here, "..", "..", "..", "..", "docs", "examples", "workflows", "outcome-image-to-video.yaml");
const KEY_SHAPED = /_(API_KEY|API_SECRET|API_TOKEN|ACCESS_KEY_ID|SECRET_ACCESS_KEY)$/;
const TERMINAL: ReadonlySet<Job["state"]> = new Set(["completed", "failed", "cancelled", "unknown_external_state"]);
const ENDED: ReadonlySet<WorkflowRunRecord["status"]> = new Set(["completed", "failed", "budget_stopped", "rejected"]);

/** The image request: explicit requirements, a maximum budget, and no provider named, so routing chooses. */
const IMAGE = {
  operation: "image.generate",
  params: { prompt: "a paper boat on a calm lake at dawn", width: 640, height: 360, output: "scenario/still.png" },
  routing: { policy: "preference", prefer: ["mock"], maxCostUsd: "0.05" } satisfies RoutingRequest,
  outcome: {
    requirements: { format: "image/png", resolution: { width: 640, height: 360 }, aspectRatio: "16:9", artifactCount: 1 },
    attempts: { max: 2 },
    maxSpendUsd: "0.05",
  } satisfies OutcomeContract,
};

const PASSED = { status: "passed" };
const ALL_PASSED = { execution: PASSED, integrity: PASSED, technical: PASSED, compliance: PASSED };

/**
 * Hold the scenario's image job before it runs until `release` is called,
 * so the submitting client is gone before anything ran. Every other job
 * (the workflow's steps) runs at once.
 */
function holdTheImage(): { beforeRun(job: Job): Promise<void> | void; release(): void } {
  let release: () => void = () => undefined;
  const held = new Promise<void>((done) => (release = done));
  return {
    beforeRun: (job) => (job.request.params.output === IMAGE.params.output ? held : undefined),
    release: () => release(),
  };
}

let h: WorkflowHarness;
let api: ApiRuntime;
const cliGate = holdTheImage();
const httpGate = holdTheImage();

beforeAll(async () => {
  h = await openWorkflowHarness({ hooks: { beforeRun: cliGate.beforeRun } });
  // The scenario is keyless: the harness's fake keys are dropped, so both runtimes see the same (empty) set of keys.
  for (const name of Object.keys(process.env)) if (KEY_SHAPED.test(name)) delete process.env[name];
  api = await startApiRuntime({ prefix: "vibe-outcome-scenario-", pollIntervalMs: 20, hooks: { beforeRun: httpGate.beforeRun } });
});

afterAll(async () => {
  cliGate.release();
  httpGate.release();
  await api?.stop();
  await h?.close();
});

/** The image's receipt checks: provider, operation, attempts, cost, artifacts and the validation evidence. */
async function expectValidatedImage(receipt: Receipt): Promise<void> {
  expect(receipt).toMatchObject({ operation: "image.generate", status: "completed", provider: "mock", cost: { usd: 0, basis: "none" } });
  expect(receipt.routing).toMatchObject({ policy: "preference", winner: { provider: "mock" } });
  expect(receipt.accounting?.cost).toEqual({ status: "confirmed", usd: "0.00", basis: "none" });
  expect(receipt.outputs).toHaveLength(1);
  const [output] = receipt.outputs;
  expect(output).toMatchObject({ mimeType: "image/png", width: 640, height: 360 });
  expect((await hashFile(output.path)).sha256).toBe(output.hash.value);
  expect(receipt.validation.technical.status).toBe("passed");
  const outcome = receipt.outcome;
  expect(outcome).toMatchObject({ contract: IMAGE.outcome, verdicts: ALL_PASSED, semantic: { status: "not_performed" }, stopReason: "outcome_met", submissions: 1 });
  expect(outcome?.attempts).toHaveLength(1);
  expect(outcome?.attempts[0]).toMatchObject({ attempt: 1, provider: "mock", cost: { status: "confirmed", usd: "0.00" }, verdicts: ALL_PASSED });
  expect(outcome?.verdicts.compliance.checks.map((check) => [check.name, check.status])).toEqual([
    ["format", "passed"],
    ["resolution", "passed"],
    ["aspect_ratio", "passed"],
    ["artifact_count", "passed"],
  ]);
  for (const check of outcome?.verdicts.compliance.checks ?? []) {
    expect(check.expected.length).toBeGreaterThan(0);
    expect(check.actual.length).toBeGreaterThan(0);
  }
}

/** The workflow receipt's checks: completed, every step validated, the video against its duration and format, the transcode's output on disk. */
async function expectValidatedWorkflow(receipt: WorkflowReceipt): Promise<void> {
  const validate = workflowReceiptValidator();
  expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
  expect(receipt).toMatchObject({ status: "completed", workflow: { name: "outcome-image-to-video", version: "1" } });
  expect(receipt.steps.map((step) => [step.id, step.operation, step.status])).toEqual([
    ["still", "image.generate", "completed"],
    ["clip", "video.generate", "completed"],
    ["final", "media.transcode", "completed"],
  ]);
  const [still, clip, final] = receipt.steps;
  for (const step of [still, clip]) {
    expect(step.receipt?.status).toBe("completed");
    expect(step.receipt?.outcome).toMatchObject({ verdicts: ALL_PASSED, stopReason: "outcome_met", submissions: 1, semantic: { status: "not_performed" } });
  }
  const checks = Object.fromEntries((clip.receipt?.outcome?.verdicts.compliance.checks ?? []).map((check) => [check.name, check]));
  expect(checks.format).toMatchObject({ status: "passed", expected: "video/mp4" });
  expect(checks.duration).toMatchObject({ status: "passed" });
  expect(Number.parseFloat(checks.duration.actual)).toBeCloseTo(2, 1);
  expect(checks.audio).toMatchObject({ status: "passed" });
  expect(final.receipt?.status).toBe("completed");
  expect(final.artifacts).toHaveLength(1);
  expect(final.artifacts[0].mimeType).toBe("video/mp4");
  for (const step of receipt.steps) {
    for (const artifact of step.artifacts) expect((await hashFile(artifact.path)).sha256).toBe(artifact.sha256);
  }
  expect(receipt.totals).toMatchObject({ estimatedUsd: "0.00", confirmedUsd: "0.00", committedUsd: "0.00", unknownSteps: [] });
  expect(receipt.budget).toMatchObject({ limit: "0.10", reserved: "0.00", settled: "0.00" });
}

interface SurfaceResult {
  imageReceipt: Receipt;
  workflowReceipt: WorkflowReceipt;
}

async function viaCli(): Promise<SurfaceResult> {
  // 1. Discover (vibe capability list).
  const capabilities = listCapabilities();
  const image = capabilities.find((capability) => capability.operation === "image.generate");
  expect(image?.providers.map((provider) => provider.id)).toContain("mock");
  expect(capabilities.map((capability) => capability.operation)).toEqual(expect.arrayContaining(["image.generate", "video.generate", "media.transcode"]));

  // 2. Validate (vibe operation validate), then submit as a durable job (vibe job submit) without waiting.
  const validated = await validateOperation(IMAGE, { cwd: h.cwd, via: "cli", stateDir: h.stateDir });
  if (!validated.ok) throw new Error(`${validated.failure.code}: ${validated.failure.error}`);
  expect(validated.validated).toMatchObject({ provider: "mock", routing: { winner: { provider: "mock" } } });
  const submitted = await executeJobSubmit({ ...IMAGE, cwd: h.cwd, via: "cli", stateDir: h.stateDir, wait: false });
  if (!submitted.success) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
  // 3. The submitting call has returned before the job ran; a fresh client reads the result (vibe job inspect).
  expect(TERMINAL.has(submitted.job.state)).toBe(false);
  cliGate.release();
  const job = await until(async () => {
    const read = await executeJobInspect({ stateDir: h.stateDir, id: submitted.job.id });
    return read.success && TERMINAL.has(read.job.state) ? read.job : undefined;
  }, "the CLI image job to end");
  expect(job.state).toBe("completed");
  expect(job.attempts).toBe(1);
  await expectValidatedImage(job.receipt!);

  // 5. The workflow (vibe workflow validate, vibe run).
  const checked = await executeWorkflowValidate({ file: EXAMPLE, cwd: h.cwd, via: "cli", stateDir: h.stateDir });
  if (!checked.success) throw new Error(`${checked.failure.code}: ${checked.failure.error}`);
  expect(checked.workflow.steps.map((step) => step.outcome !== undefined)).toEqual([true, true, false]);
  const run = await executeWorkflowRun({ file: EXAMPLE, cwd: h.cwd, via: "cli", stateDir: h.stateDir, waitPollMs: 20, waitTimeoutMs: 60_000 });
  if (!run.success) throw new Error(`${run.failure.code}: ${run.failure.error}`);
  expect(run.run.status).toBe("completed");
  return { imageReceipt: job.receipt!, workflowReceipt: run.receipt! };
}

async function viaHttp(): Promise<SurfaceResult> {
  // 1. Discover.
  const discovered = await api.request("GET", "/v1/capabilities");
  expect(discovered.status).toBe(200);
  const capabilities = (discovered.json as { capabilities: Array<{ operation: string; providers: Array<{ id: string }> }> }).capabilities;
  expect(capabilities.find((capability) => capability.operation === "image.generate")?.providers.map((provider) => provider.id)).toContain("mock");
  expect(capabilities.map((capability) => capability.operation)).toEqual(expect.arrayContaining(["image.generate", "video.generate", "media.transcode"]));

  // 2. Validate, then submit as a durable job; each request is its own connection, closed once answered.
  const validated = await api.request("POST", "/v1/operations/validate", { body: IMAGE });
  expect(validated.status, validated.text).toBe(200);
  expect(validated.json).toMatchObject({ validated: { provider: "mock", routing: { winner: { provider: "mock" } } } });
  const submitted = await api.request("POST", "/v1/jobs", { body: IMAGE });
  expect(submitted.status, submitted.text).toBe(201);
  const submittedJob = (submitted.json as { job: Job }).job;
  // 3. The submitting client is gone before the job ran; a fresh client reads the result.
  expect(TERMINAL.has(submittedJob.state)).toBe(false);
  httpGate.release();
  const job = await until(async () => {
    const read = await api.request("GET", `/v1/jobs/${submittedJob.id}`);
    const found = (read.json as { job?: Job } | undefined)?.job;
    return found && TERMINAL.has(found.state) ? found : undefined;
  }, "the HTTP image job to end");
  expect(job.state).toBe("completed");
  expect(job.attempts).toBe(1);
  const receiptRead = await api.request("GET", `/v1/jobs/${job.id}/receipt`);
  expect(receiptRead.status).toBe(200);
  const imageReceipt = (receiptRead.json as { receipt: Receipt }).receipt;
  expect(imageReceipt).toEqual(job.receipt);
  await expectValidatedImage(imageReceipt);

  // 5. The workflow, sent as its parsed definition.
  const definition = parse(readFileSync(EXAMPLE, "utf-8")) as Record<string, unknown>;
  const checked = await api.request("POST", "/v1/workflows/validate", { body: { definition } });
  expect(checked.status, checked.text).toBe(200);
  const started = await api.request("POST", "/v1/workflows/execute", { body: { definition } });
  expect(started.status, started.text).toBe(201);
  const runId = (started.json as { run: WorkflowRunRecord }).run.id;
  const run = await until(async () => {
    const read = await api.request("GET", `/v1/workflows/runs/${runId}`);
    const found = (read.json as { run?: WorkflowRunRecord } | undefined)?.run;
    return found && ENDED.has(found.status) ? found : undefined;
  }, "the HTTP workflow run to end", 60_000);
  expect(run.status).toBe("completed");
  const workflowReceipt = run.receipt as unknown as WorkflowReceipt;

  // The validated final output is returned by the API too, byte for byte.
  const final = workflowReceipt.steps[2].artifacts[0];
  const fetched = await api.request("GET", `/v1/artifacts/${final.sha256}`);
  expect(fetched.status).toBe(200);
  expect(fetched.body.length).toBe(final.bytes);
  return { imageReceipt, workflowReceipt };
}

describe.skipIf(!ffmpegToolsAvailable())("the section 43 scenario through the CLI and the HTTP API", () => {
  it("validates, routes and runs the image as a durable job, runs the workflow, and gives equal receipts on both surfaces", async () => {
    expect(Object.keys(process.env).filter((name) => KEY_SHAPED.test(name))).toEqual([]);
    const cli = await viaCli();
    await expectValidatedWorkflow(cli.workflowReceipt);
    const http = await viaHttp();
    await expectValidatedWorkflow(http.workflowReceipt);

    expect(normalize(http.imageReceipt)).toEqual(normalize(cli.imageReceipt));
    expect(normalize(http.workflowReceipt)).toEqual(normalize(cli.workflowReceipt));
  }, 120_000);
});

/** Ids, timestamps and durations: run-specific, replaced by a placeholder. */
const RUN_SPECIFIC = new Set(["executionId", "jobId", "runId", "takeId", "startedAt", "finishedAt", "durationMs"]);
/** The surface that submitted: `cli` on one, `http` on the other. */
const SURFACE = new Set(["via"]);

/**
 * A receipt with its run-specific fields replaced: ids, timestamps and
 * durations by a placeholder, absolute paths by their file name, the
 * runtime id by a placeholder, the submitting surface by a placeholder.
 */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => {
        if (RUN_SPECIFIC.has(key)) return [key, `<${key}>`];
        if (SURFACE.has(key)) return [key, "<surface>"];
        if (key === "runtime" && child && typeof child === "object") return [key, normalize({ ...child, id: "<runtime>" })];
        return [key, normalize(child)];
      }),
    );
  }
  if (typeof value === "string" && isAbsolute(value)) return basename(value);
  return value;
}
