/**
 * The execution API's contract, route family by route family, against an
 * in-process runtime with the mock provider (and, for approval, the fake
 * provider network): status codes and response shapes, job pagination,
 * idempotency replay and conflict, correlation ids, workflows through the
 * orchestrator, receipts and artifacts read back on a new connection after
 * the submitting one closed, and structured 404s.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { estimateOperation } from "../execution/execute.js";
import type { Job, JobEvent } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { startApiRuntime, type ApiResponse, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";

let api: ApiRuntime | undefined;
let net: FakeProviderNetwork | undefined;
const savedEnv = { ...process.env };

afterEach(async () => {
  await api?.stop();
  api = undefined;
  net?.uninstall();
  net = undefined;
  process.env = { ...savedEnv };
});

const mockImage = (output: string, extra: Record<string, unknown> = {}) => ({
  operation: "image.generate",
  params: { provider: "mock", prompt: "a title card", width: 48, height: 24, output, ...extra },
});

function data<T = Record<string, unknown>>(response: ApiResponse): T {
  if (!response.json) throw new Error(`not JSON (${response.status}): ${response.text}`);
  return response.json as T;
}

function errorOf(response: ApiResponse): { code: string; message: string; exitCode: number; retryable: boolean; data?: Record<string, unknown> } {
  const body = data<{ error?: { code: string; message: string; exitCode: number; retryable: boolean; data?: Record<string, unknown> } }>(response);
  if (!body.error) throw new Error(`no error in ${response.status}: ${response.text}`);
  return body.error;
}

async function submit(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ status: number; job: Job; replay: boolean }> {
  const response = await api!.request("POST", "/v1/jobs", { body, headers });
  if (response.status !== 201 && response.status !== 200) throw new Error(`submit ${response.status}: ${response.text}`);
  const { job, replay } = data<{ job: Job; replay: boolean }>(response);
  return { status: response.status, job, replay };
}

async function settle(): Promise<void> {
  await api!.runtime.engine.idle();
}

describe("runtime health and discovery", () => {
  it("GET /v1/health answers status, version, pid, state directory and counts with the schema version", async () => {
    api = await startApiRuntime();
    const response = await api.request("GET", "/v1/health");
    expect(response.status).toBe(200);
    expect(response.headers["vibeframe-schema-version"]).toBe("1");
    const body = data(response);
    expect(body).toMatchObject({ schemaVersion: "1", status: "ok", pid: process.pid, stateDir: api.stateDir });
    expect(typeof body.version).toBe("string");
    expect(body.counts).toMatchObject({ queued: 0, completed: 0 });
  });

  it("GET /v1/capabilities lists every operation's descriptor", async () => {
    api = await startApiRuntime();
    const body = data<{ capabilities: Array<{ operation: string; schemaVersion: string; providers: unknown[] }> }>(await api.request("GET", "/v1/capabilities"));
    const operations = body.capabilities.map((c) => c.operation);
    expect(operations).toEqual(expect.arrayContaining(["image.generate", "video.generate", "media.inspect"]));
    for (const capability of body.capabilities) expect(capability.schemaVersion).toBe("1");
  });

  it("GET /v1/providers and GET /v1/models are derived from the capability descriptors", async () => {
    api = await startApiRuntime();
    const capabilities = data<{ capabilities: Array<{ operation: string; providers: Array<{ id: string; models: Array<{ id: string }> }> }> }>(
      await api.request("GET", "/v1/capabilities"),
    ).capabilities;
    const providers = data<{ providers: Array<{ id: string; mock: boolean; operations: string[]; models: string[] }> }>(await api.request("GET", "/v1/providers")).providers;
    const models = data<{ models: Array<{ id: string; provider: string; operations: string[]; default: boolean }> }>(await api.request("GET", "/v1/models")).models;

    const mock = providers.find((p) => p.id === "mock");
    expect(mock).toMatchObject({ mock: true, models: [] });
    expect(mock?.operations).toContain("image.generate");
    for (const capability of capabilities) {
      for (const provider of capability.providers) {
        const listed = providers.find((p) => p.id === provider.id);
        expect(listed?.operations).toContain(capability.operation);
        for (const model of provider.models) {
          expect(listed?.models).toContain(model.id);
          expect(models.find((m) => m.provider === provider.id && m.id === model.id)?.operations).toContain(capability.operation);
        }
      }
    }
    expect(models.length).toBeGreaterThan(0);
  });
});

describe("operations validate and estimate", () => {
  it("validates a request without creating a job, and refuses bad params with a structured 400", async () => {
    api = await startApiRuntime();
    const response = await api.request("POST", "/v1/operations/validate", { body: mockImage("card.png") });
    expect(response.status).toBe(200);
    expect(data(response).validated).toMatchObject({ operation: "image.generate", provider: "mock", executionMode: "sync" });

    const bad = await api.request("POST", "/v1/operations/validate", { body: mockImage("card.png", { width: "wide" }) });
    expect(bad.status).toBe(400);
    expect(errorOf(bad)).toMatchObject({ code: "USAGE_ERROR", exitCode: 2, retryable: false });

    const unknown = await api.request("POST", "/v1/operations/validate", { body: { operation: "nope.op", params: {} } });
    expect(unknown.status).toBe(400);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("estimates a request: the mock costs exactly zero", async () => {
    api = await startApiRuntime();
    const response = await api.request("POST", "/v1/operations/estimate", { body: mockImage("card.png") });
    expect(response.status).toBe(200);
    expect(data(response).estimate).toMatchObject({ operation: "image.generate", provider: "mock", estimate: { usd: "0.00" }, refusal: null });
    expect(api.runtime.store.listJobs()).toEqual([]);
  });
});

describe("jobs: submit, get, list, cancel, retry, approve", () => {
  it("submits a job (201) that runs in a runtime workspace, and gets it back completed", async () => {
    api = await startApiRuntime();
    const { status, job, replay } = await submit(mockImage("card.png"));
    expect(status).toBe(201);
    expect(replay).toBe(false);
    expect(job.request.via).toBe("http");
    expect(job.request.cwd.startsWith(join(api.stateDir, "workspaces"))).toBe(true);
    await settle();

    const got = await api.request("GET", `/v1/jobs/${job.id}`);
    expect(got.status).toBe(200);
    const done = data<{ job: Job }>(got).job;
    expect(done.state).toBe("completed");
    expect(done.receipt?.status).toBe("completed");
    expect(existsSync(join(job.request.cwd, "card.png"))).toBe(true);
  });

  it("refuses a malformed submission with a structured 400 and an unknown job with a structured 404", async () => {
    api = await startApiRuntime();
    const missing = await api.request("POST", "/v1/jobs", { body: { params: {} } });
    expect(missing.status).toBe(400);
    expect(errorOf(missing).code).toBe("USAGE_ERROR");
    const notFound = await api.request("GET", "/v1/jobs/job_nope");
    expect(notFound.status).toBe(404);
    expect(errorOf(notFound)).toMatchObject({ code: "JOB_NOT_FOUND", exitCode: 3 });
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("walks the job list in pages smaller than the job count and returns every job exactly once", async () => {
    api = await startApiRuntime();
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await submit(mockImage(`card-${i}.png`))).job.id);
    await settle();

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await api.request("GET", `/v1/jobs?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(response.status).toBe(200);
      const page = data<{ jobs: Job[]; nextCursor: string | null }>(response);
      expect(page.jobs.length).toBeLessThanOrEqual(3);
      seen.push(...page.jobs.map((job) => job.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== null && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(ids.length);
    expect(new Set(seen)).toEqual(new Set(ids));

    const completed = data<{ jobs: Job[] }>(await api.request("GET", "/v1/jobs?state=completed")).jobs;
    expect(completed).toHaveLength(7);
    expect(data<{ jobs: Job[] }>(await api.request("GET", "/v1/jobs?state=queued")).jobs).toEqual([]);

    for (const query of ["limit=0", "limit=201", "limit=x", "cursor=%25%25", "state=sleeping"]) {
      const bad = await api.request("GET", `/v1/jobs?${query}`);
      expect(bad.status, query).toBe(400);
      expect(errorOf(bad).code, query).toBe("USAGE_ERROR");
    }
  });

  it("replays the same idempotency key and request (200, one job), refuses the key with another request (409), and keeps the correlation id", async () => {
    api = await startApiRuntime();
    const first = await submit({ ...mockImage("card.png"), correlationId: "order-42" }, { "Idempotency-Key": "key-1" });
    expect(first).toMatchObject({ status: 201, replay: false });
    expect(first.job.correlationId).toBe("order-42");
    const again = await submit({ ...mockImage("card.png"), correlationId: "order-42" }, { "Idempotency-Key": "key-1" });
    expect(again).toMatchObject({ status: 200, replay: true });
    expect(again.job.id).toBe(first.job.id);
    const viaBody = await submit({ ...mockImage("card.png"), idempotencyKey: "key-1" });
    expect(viaBody.job.id).toBe(first.job.id);
    expect(api.runtime.store.listJobs()).toHaveLength(1);

    const conflict = await api.request("POST", "/v1/jobs", { body: mockImage("other.png"), headers: { "Idempotency-Key": "key-1" } });
    expect(conflict.status).toBe(409);
    expect(errorOf(conflict)).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", data: { jobId: first.job.id } });
    expect(api.runtime.store.listJobs()).toHaveLength(1);

    await settle();
    const got = data<{ job: Job }>(await api.request("GET", `/v1/jobs/${first.job.id}`)).job;
    expect(got.correlationId).toBe("order-42");
    const listed = data<{ jobs: Job[] }>(await api.request("GET", "/v1/jobs")).jobs;
    expect(listed.find((job) => job.id === first.job.id)?.correlationId).toBe("order-42");
  });

  it("cancels a queued job (and refuses to retry it with 409), and retries a failed one", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    api = await startApiRuntime({
      concurrency: 1,
      hooks: {
        beforeRun: async (job) => {
          const output = job.request.params.output;
          if (output === "held.png") await gate;
          // Occupy the output on the first attempt, so that run fails.
          if (output === "taken.png" && job.attempts === 1) {
            mkdirSync(job.request.cwd, { recursive: true });
            writeFileSync(join(job.request.cwd, "taken.png"), "x");
          }
        },
      },
    });
    const held = await submit(mockImage("held.png"));
    const queued = await submit(mockImage("queued.png"));
    const cancelled = await api.request("POST", `/v1/jobs/${queued.job.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(data<{ job: Job }>(cancelled).job.state).toBe("cancelled");
    const cancelAgain = await api.request("POST", `/v1/jobs/${queued.job.id}/cancel`);
    expect(cancelAgain.status).toBe(409);
    expect(errorOf(cancelAgain).code).toBe("JOB_ALREADY_TERMINAL");
    release();
    await settle();
    expect(api.runtime.store.getJob(held.job.id)?.state).toBe("completed");
    const notRetryable = await api.request("POST", `/v1/jobs/${held.job.id}/retry`);
    expect(notRetryable.status).toBe(409);
    expect(errorOf(notRetryable).code).toBe("JOB_NOT_RETRYABLE");

    const failing = await submit(mockImage("taken.png"));
    await settle();
    const failed = api.runtime.store.getJob(failing.job.id)!;
    expect(failed.state).toBe("failed");
    rmSync(join(failed.request.cwd, "taken.png"));
    const retried = await api.request("POST", `/v1/jobs/${failing.job.id}/retry`, { body: {} });
    expect(retried.status, retried.text).toBe(200);
    expect(data<{ job: Job }>(retried).job.attempts).toBe(2);
    await settle();
    expect(api.runtime.store.getJob(failing.job.id)?.state).toBe("completed");
  });

  it("approves a job only with the approval token, recorded as approved via http; a job that does not wait is a 409", async () => {
    Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
    net = createFakeProviderNetwork();
    net.install();
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    const grok = { provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" };
    api = await startApiRuntime({
      prepare: (_root, stateDir) => {
        const written = writePolicy(stateDir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
        if (!written.ok) throw new Error(written.failure.error);
      },
    });
    const estimated = await estimateOperation({ operation: "video.generate", params: grok }, { cwd: api.root, via: "http", stateDir: api.stateDir });
    expect(estimated.ok && estimated.estimate.estimate.usd).toBeTruthy();

    const { job } = await submit({ operation: "video.generate", params: grok });
    expect(job.state).toBe("waiting_approval");

    // The API token submits but never approves: an agent handed it cannot clear its own spend.
    const withApiToken = await api.request("POST", `/v1/jobs/${job.id}/approve`);
    expect(withApiToken.status).toBe(403);
    expect(errorOf(withApiToken).code).toBe("APPROVAL_NOT_ALLOWED");
    expect(api.runtime.store.getJob(job.id)?.state).toBe("waiting_approval");
    expect(sim.counts.grok.submits).toBe(0);

    // The approval token approves and does nothing else.
    for (const [method, path, body] of [
      ["GET", "/v1/jobs", undefined],
      ["GET", `/v1/jobs/${job.id}`, undefined],
      ["POST", "/v1/jobs", mockImage("by-approver.png")],
    ] as const) {
      const refused = await api.request(method, path, { token: api.approvalToken, body });
      expect(refused.status, `${method} ${path}`).toBe(401);
      expect(errorOf(refused).code).toBe("RUNTIME_UNAUTHORIZED");
    }
    expect(api.runtime.store.listJobs()).toHaveLength(1);

    const approved = await api.request("POST", `/v1/jobs/${job.id}/approve`, { token: api.approvalToken });
    expect(approved.status, approved.text).toBe(200);
    const after = data<{ job: Job }>(approved).job;
    expect(after.policy?.approvedBy?.via).toBe("http");
    expect(approved.text).not.toContain(api.approvalToken);

    const again = await api.request("POST", `/v1/jobs/${job.id}/approve`, { token: api.approvalToken });
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe("JOB_NOT_WAITING_APPROVAL");
  });

  it("refuses every approval over HTTP when authentication is off, leaving the job waiting with nothing sent", async () => {
    Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
    net = createFakeProviderNetwork();
    net.install();
    const sim = simulateAsyncVideoProvider(net, { pollsUntilDone: 0 });
    api = await startApiRuntime({
      api: { auth: false },
      prepare: (_root, stateDir) => {
        const written = writePolicy(stateDir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
        if (!written.ok) throw new Error(written.failure.error);
      },
    });
    const { job } = await submit({ operation: "video.generate", params: { provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" } });
    expect(job.state).toBe("waiting_approval");
    const refused = await api.request("POST", `/v1/jobs/${job.id}/approve`, { token: null });
    expect(refused.status).toBe(403);
    expect(errorOf(refused)).toMatchObject({ code: "APPROVAL_NOT_ALLOWED" });
    expect(errorOf(refused).message).toContain("authentication");
    expect(api.runtime.store.getJob(job.id)?.state).toBe("waiting_approval");
    expect(sim.counts.grok.submits).toBe(0);
  });
});

describe("job events as JSON", () => {
  it("returns the job's events once with Accept: application/json, and after a seq with lastEventId", async () => {
    api = await startApiRuntime();
    const { job } = await submit(mockImage("card.png"));
    await settle();
    const all = api.runtime.store.events(job.id);
    const response = await api.request("GET", `/v1/jobs/${job.id}/events`, { headers: { Accept: "application/json" } });
    expect(response.status).toBe(200);
    expect(data(response)).toMatchObject({ jobId: job.id, state: "completed", events: all });
    const later = data<{ events: JobEvent[] }>(await api.request("GET", `/v1/jobs/${job.id}/events?lastEventId=${all[0].seq}`, { headers: { Accept: "application/json" } }));
    expect(later.events).toEqual(all.slice(1));
    const bad = await api.request("GET", `/v1/jobs/${job.id}/events?lastEventId=abc`, { headers: { Accept: "application/json" } });
    expect(bad.status).toBe(400);
    const unknown = await api.request("GET", "/v1/jobs/job_nope/events");
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown).code).toBe("JOB_NOT_FOUND");
  });
});

describe("receipts and job artifacts after the submitting connection closed", () => {
  it("reads a completed job's receipt by job and by execution id, and downloads its output by hash", async () => {
    api = await startApiRuntime();
    // Each request is its own connection: the submitting one is closed before the reads.
    const { job } = await submit(mockImage("card.png"));
    await settle();

    const byJob = await api.request("GET", `/v1/jobs/${job.id}/receipt`);
    expect(byJob.status).toBe(200);
    const receipt = data<{ jobId: string; receipt: { executionId: string; operation: string; status: string; outputs: Array<{ hash: { value: string } }> } }>(byJob);
    expect(receipt).toMatchObject({ jobId: job.id, receipt: { operation: "image.generate", status: "completed" } });

    const byId = await api.request("GET", `/v1/receipts/${receipt.receipt.executionId}`);
    expect(byId.status).toBe(200);
    expect(data(byId).receipt).toEqual(receipt.receipt);

    const sha256 = receipt.receipt.outputs[0].hash.value;
    const download = await api.request("GET", `/v1/artifacts/${sha256}`);
    expect(download.status).toBe(200);
    expect(download.headers["content-type"]).toBe("image/png");
    expect(download.headers.etag).toBe(`"${sha256}"`);
    expect(createHash("sha256").update(download.body).digest("hex")).toBe(sha256);
  });

  it("answers an unknown receipt, a job without a receipt, and an unknown artifact with structured 404s", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    api = await startApiRuntime({ hooks: { beforeRun: () => gate } });
    const unknownReceipt = await api.request("GET", "/v1/receipts/exec_nope");
    expect(unknownReceipt.status).toBe(404);
    expect(errorOf(unknownReceipt)).toMatchObject({ code: "RECEIPT_NOT_FOUND", exitCode: 3 });

    const { job } = await submit(mockImage("card.png"));
    const pending = await api.request("GET", `/v1/jobs/${job.id}/receipt`);
    expect(pending.status).toBe(404);
    expect(errorOf(pending).code).toBe("RECEIPT_NOT_FOUND");
    release();
    await settle();

    const unknownArtifact = await api.request("GET", `/v1/artifacts/${"0".repeat(64)}`);
    expect(unknownArtifact.status).toBe(404);
    expect(errorOf(unknownArtifact)).toMatchObject({ code: "ARTIFACT_NOT_FOUND", exitCode: 3 });
    const malformed = await api.request("GET", "/v1/artifacts/not-a-hash");
    expect(malformed.status).toBe(400);
  });
});

describe("workflows through the orchestrator", () => {
  const definition = {
    version: 1,
    name: "api-card",
    inputs: { subject: { type: "string", default: "a lighthouse" } },
    steps: [
      { id: "still", operation: "image.generate", params: { provider: "mock", prompt: "${{ inputs.subject }} at dawn", output: "still.png", width: 32, height: 18 } },
    ],
  };

  it("validates and estimates a definition without running it, and refuses an invalid one with a structured 400", async () => {
    api = await startApiRuntime();
    const validated = await api.request("POST", "/v1/workflows/validate", { body: { definition, inputs: { subject: "a boat" } } });
    expect(validated.status).toBe(200);
    expect(data(validated)).toMatchObject({ name: "api-card", version: "1", inputs: { subject: "a boat" }, plan: { groups: [["still"]] } });

    const estimated = await api.request("POST", "/v1/workflows/estimate", { body: { definition } });
    expect(estimated.status).toBe(200);
    expect(data(estimated)).toMatchObject({ estimate: { name: "api-card", totalUsd: "0.00", lowerBound: false } });

    const invalid = await api.request("POST", "/v1/workflows/validate", { body: { definition: { ...definition, steps: [{ id: "x", operation: "nope.op", params: {} }] } } });
    expect(invalid.status).toBe(400);
    expect(errorOf(invalid).code).toMatch(/^WORKFLOW_/);
    const notObject = await api.request("POST", "/v1/workflows/execute", { body: { definition: "steps: []" } });
    expect(notObject.status).toBe(400);
    expect(api.runtime.store.listJobs()).toEqual([]);
    expect(api.runtime.store.listWorkflowRuns()).toEqual([]);
  });

  it("executes a workflow in the runtime's orchestrator (201) and reads the run back completed with its receipt", async () => {
    api = await startApiRuntime();
    const started = await api.request("POST", "/v1/workflows/execute", { body: { definition } });
    expect(started.status, started.text).toBe(201);
    const run = data<{ run: { id: string; via: string; status: string } }>(started).run;
    expect(run.via).toBe("http");

    for (let i = 0; i < 20 && api.runtime.store.getWorkflowRun(run.id)?.status === "running"; i++) {
      await api.runtime.engine.idle();
      await api.runtime.orchestrator.advance();
    }
    const read = await api.request("GET", `/v1/workflows/runs/${run.id}`);
    expect(read.status).toBe(200);
    const stored = data<{ run: { status: string; receipt?: { status: string }; steps: Record<string, { jobId?: string }> } }>(read).run;
    expect(stored.status).toBe("completed");
    expect(stored.receipt?.status).toBe("completed");
    const jobId = stored.steps.still.jobId!;
    expect(api.runtime.store.getJob(jobId)?.request.via).toBe("http");

    const missing = await api.request("GET", "/v1/workflows/runs/wf_nope");
    expect(missing.status).toBe(404);
    expect(errorOf(missing).code).toBe("WORKFLOW_RUN_NOT_FOUND");
  });
});

describe("routing", () => {
  it("answers an unknown path with a structured 404 and a known path with another method with a 405", async () => {
    api = await startApiRuntime();
    const unknown = await api.request("GET", "/v1/nothing-here");
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown).code).toBe("ROUTE_NOT_FOUND");
    const method = await api.request("DELETE", "/v1/jobs");
    expect(method.status).toBe(405);
    expect(method.headers.allow).toBe("GET, POST");
  });
});
