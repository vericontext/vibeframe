/**
 * The SDK against a real runtime: `vibe runtime start` from the built CLI
 * (and, for a job held open, the CLI's runtime fixture on the fake provider
 * network), each its own OS process on a fresh state directory. Nothing
 * here stubs the server.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createClient, receiptSucceeded, VibeFrameApiError, type Job, type OutcomeContract } from "./index.js";
import { runCli, sandbox, SDK_ROOT, startFixture, startRuntime, stopAll } from "./testing/runtime.js";

afterEach(stopAll);

const IMAGE = { provider: "mock", prompt: "a paper boat at dawn", width: 64, height: 36, output: "boat.png" };

/** The runtime measures an outcome contract with ffprobe and FFmpeg; without them those tests are skipped. */
const FFMPEG_TOOLS = ["ffmpeg", "ffprobe"].every((tool) => spawnSync(tool, ["-version"], { stdio: "ignore" }).status === 0);

async function sha256Of(body: ReadableStream<Uint8Array>): Promise<string> {
  const hash = createHash("sha256");
  const reader = body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    hash.update(chunk.value);
  }
  return hash.digest("hex");
}

/** The error a promise rejects with, which must be a `VibeFrameApiError`. */
async function apiError(promise: Promise<unknown>): Promise<VibeFrameApiError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(VibeFrameApiError);
  return error as VibeFrameApiError;
}

describe("the SDK against a runtime from the built CLI", () => {
  it("submits an image job on the mock provider, waits for it, downloads its artifact and reads its receipt both ways", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });

    const capabilities = await client.capabilities.list();
    expect(capabilities.map((capability) => capability.operation)).toContain("image.generate");
    expect((await client.providers.list()).find((provider) => provider.id === "mock")?.operations).toContain("image.generate");
    expect(Array.isArray(await client.models.list())).toBe(true);
    expect(await client.operations.validate({ operation: "image.generate", params: IMAGE })).toMatchObject({ operation: "image.generate", provider: "mock" });
    expect(await client.operations.estimate({ operation: "image.generate", params: IMAGE })).toMatchObject({ estimate: { usd: "0.00" }, refusal: null });

    const submitted = await client.jobs.submit({ operation: "image.generate", params: IMAGE, idempotencyKey: "boat-1", correlationId: "order-7" });
    expect(submitted.replay).toBe(false);
    expect(submitted.job).toMatchObject({ operation: "image.generate", correlationId: "order-7", request: { via: "http" } });
    const replayed = await client.jobs.submit({ operation: "image.generate", params: IMAGE, idempotencyKey: "boat-1" });
    expect(replayed).toMatchObject({ replay: true, job: { id: submitted.job.id } });

    const job = await client.jobs.wait(submitted.job.id, { timeoutMs: 30_000 });
    expect(job.state).toBe("completed");
    expect(job.artifacts).toHaveLength(1);
    const [artifact] = job.artifacts;

    const download = await client.artifacts.download(artifact.hash.value);
    expect(download.mimeType).toBe("image/png");
    expect(download.bytes).toBe(artifact.bytes);
    expect(await sha256Of(download.body)).toBe(artifact.hash.value);

    const forJob = await client.receipts.forJob(job.id);
    expect(forJob).toMatchObject({ operation: "image.generate", status: "completed", jobId: job.id });
    expect(forJob.outputs[0].hash.value).toBe(artifact.hash.value);
    const byId = await client.receipts.get(forJob.executionId);
    expect(byId).toEqual(forJob);
    expect((await client.jobs.get(job.id)).receipt).toEqual(forJob);
  });

  it("uploads bytes as a stream and downloads the same bytes by their hash", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const bytes = new TextEncoder().encode("vibeframe sdk upload\n".repeat(4096));
    const expected = createHash("sha256").update(bytes).digest("hex");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 8192) controller.enqueue(bytes.subarray(at, at + 8192));
        controller.close();
      },
    });

    const uploaded = await client.artifacts.upload(stream, { mimeType: "text/plain" });
    expect(uploaded).toMatchObject({ id: expected, sha256: expected, bytes: bytes.length });
    expect(await client.artifacts.upload(bytes)).toMatchObject({ id: expected });
    expect(await client.artifacts.upload(new Blob([bytes]))).toMatchObject({ id: expected });

    const download = await client.artifacts.download(uploaded.id);
    expect(await sha256Of(download.body)).toBe(expected);
    const missing = await apiError(client.artifacts.download("0".repeat(64)));
    expect(missing).toMatchObject({ status: 404, code: "ARTIFACT_NOT_FOUND" });
  });

  it("walks every job with jobs.list pages smaller than the job count, each job once", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, prompt: `card ${i}` } })).job.id);

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await client.jobs.list({ limit: 2, ...(cursor !== undefined ? { cursor } : {}) });
      expect(page.jobs.length).toBeLessThanOrEqual(2);
      seen.push(...page.jobs.map((job: Job) => job.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined);
    expect(pages).toBe(3);
    expect(seen).toEqual(ids);

    for (const id of ids) await client.jobs.wait(id, { timeoutMs: 30_000 });
    const completed = await client.jobs.list({ state: "completed" });
    expect(completed.jobs.map((job) => job.id).sort()).toEqual([...ids].sort());
    expect(completed.nextCursor).toBeNull();
  });

  it("submits with caller context, reads it back from the job, its events and its receipt, lists by correlation id, and reads the runtime id from health", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const caller = { application: "creative app", correlationId: "shot 12 / take ü", externalProjectRef: "https://example.test/projects/../p 1?x=1" };

    const health = await client.health();
    expect(health.runtimeId).toMatch(/^rt_[0-9a-f]{32}$/);

    const submitted = await client.jobs.submit({ operation: "image.generate", params: IMAGE, caller });
    expect(submitted.job.caller).toEqual(caller);
    expect(submitted.job.correlationId).toBe(caller.correlationId);
    const other = await client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, prompt: "another" }, caller: { correlationId: "other" } });
    const legacy = await client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, prompt: "legacy" }, correlationId: "other" });
    expect(legacy.job.caller).toBeUndefined();
    const plain = await client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, prompt: "plain" } });
    expect(plain.job.caller).toBeUndefined();

    const events = [];
    for await (const event of client.jobs.subscribe(submitted.job.id)) events.push(event);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event.caller).toEqual(caller);

    const job = await client.jobs.wait(submitted.job.id, { timeoutMs: 30_000 });
    expect(job.state).toBe("completed");
    expect((await client.jobs.get(job.id)).caller).toEqual(caller);

    const receipt = await client.receipts.forJob(job.id);
    expect(receipt.caller).toEqual(caller);
    expect(receipt.runtime).toEqual({ id: health.runtimeId });
    expect(await client.receipts.get(receipt.executionId)).toEqual(receipt);

    const byCaller = await client.jobs.list({ correlationId: caller.correlationId });
    expect(byCaller.jobs.map((listed) => listed.id)).toEqual([job.id]);
    expect(byCaller.jobs[0].caller).toEqual(caller);
    expect((await client.jobs.list({ correlationId: "other" })).jobs.map((listed) => listed.id)).toEqual([other.job.id, legacy.job.id]);
    const firstPage = await client.jobs.list({ correlationId: "other", limit: 1 });
    expect(firstPage.jobs.map((listed) => listed.id)).toEqual([other.job.id]);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await client.jobs.list({ correlationId: "other", limit: 1, cursor: firstPage.nextCursor as string });
    expect(secondPage).toMatchObject({ jobs: [{ id: legacy.job.id }], nextCursor: null });
    expect((await client.jobs.list({ correlationId: "unknown" })).jobs).toEqual([]);
    expect((await client.jobs.list({ correlationId: caller.correlationId, state: "completed" })).jobs.map((listed) => listed.id)).toEqual([job.id]);
    expect((await client.jobs.list({ correlationId: caller.correlationId, state: "failed" })).jobs).toEqual([]);
    expect((await client.jobs.list()).jobs).toHaveLength(4);
  });

  it("sends a routing member with validate, estimate and submit, and reads the same decision back from each, the job and its receipt", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    // No provider named: routing chooses. The mock provider runs only when a request names it, here in prefer.
    const params = { prompt: "a paper boat at dawn", width: 64, height: 36, output: "routed.png" };
    const routing = { prefer: ["mock"], execution: "prefer_local" as const };

    const validated = await client.operations.validate({ operation: "image.generate", params, routing });
    expect(validated.provider).toBe("mock");
    expect(validated.routing).toMatchObject({ version: "1", policy: "preference", prefer: ["mock"], winner: { provider: "mock", location: "local" } });
    expect(validated.routing.candidates.find((candidate) => candidate.provider === "mock")).toMatchObject({ eligible: true, reason: { code: "eligible" } });
    expect((await client.operations.estimate({ operation: "image.generate", params, routing })).routing).toEqual(validated.routing);

    const submitted = await client.jobs.submit({ operation: "image.generate", params, routing });
    expect(submitted.job.request.routing).toEqual(routing);
    expect(submitted.job.routing).toEqual(validated.routing);
    const job = await client.jobs.wait(submitted.job.id, { timeoutMs: 30_000 });
    expect(job).toMatchObject({ state: "completed", provider: "mock" });
    expect(job.routing).toEqual(validated.routing);
    expect((await client.receipts.forJob(job.id)).routing).toEqual(validated.routing);

    // A request no candidate can serve: NO_ELIGIBLE_PROVIDER with every candidate's reason, and no job.
    const refused = await apiError(client.jobs.submit({ operation: "image.generate", params, routing: { execution: "cloud_only" } }));
    expect(refused).toMatchObject({ status: 422, code: "NO_ELIGIBLE_PROVIDER" });
    const decision = refused.data?.routing as { winner: unknown; candidates: Array<{ eligible: boolean }> } | undefined;
    expect(decision?.winner).toBeNull();
    expect(decision?.candidates.every((candidate) => !candidate.eligible)).toBe(true);
    expect((await client.jobs.list()).jobs.map((listed) => listed.id)).toEqual([job.id]);
  });

  it("forwards the routing member of a submit in the request body", async () => {
    const bodies: unknown[] = [];
    const client = createClient({
      baseUrl: "http://127.0.0.1:9",
      token: "api-token-0123456789abcdef",
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ schemaVersion: "1", job: { id: "job-1" }, replay: false }), { status: 201, headers: { "Content-Type": "application/json" } });
      },
    });
    await client.jobs.submit({ operation: "image.generate", params: { prompt: "x", output: "x.png" }, routing: { policy: "cheapest", maxCostUsd: "0.05" } });
    await client.jobs.submit({ operation: "image.generate", params: { prompt: "x", output: "x.png" } });
    expect(bodies).toEqual([
      { operation: "image.generate", params: { prompt: "x", output: "x.png" }, routing: { policy: "cheapest", maxCostUsd: "0.05" } },
      { operation: "image.generate", params: { prompt: "x", output: "x.png" } },
    ]);
  });

  it("forwards the outcome member of submit, validate and estimate in the request body, and leaves it out when absent", async () => {
    const bodies: Array<{ path: string; body: unknown }> = [];
    const client = createClient({
      baseUrl: "http://127.0.0.1:9",
      token: "api-token-0123456789abcdef",
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        bodies.push({ path, body: JSON.parse(String(init?.body)) });
        const answer = path === "/v1/jobs" ? { job: { id: "job-1" }, replay: false } : path.endsWith("/validate") ? { validated: {} } : { estimate: {} };
        return new Response(JSON.stringify({ schemaVersion: "1", ...answer }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    const outcome: OutcomeContract = { requirements: { format: "video/mp4", durationSeconds: { min: 4, max: 6 } }, attempts: { max: 2 }, maxSpendUsd: "0.50" };
    const request = { operation: "video.generate", params: { prompt: "x", output: "x.mp4" } };
    await client.operations.validate({ ...request, outcome });
    await client.operations.estimate({ ...request, outcome });
    await client.jobs.submit({ ...request, outcome });
    await client.jobs.submit(request);
    expect(bodies).toEqual([
      { path: "/v1/operations/validate", body: { ...request, outcome } },
      { path: "/v1/operations/estimate", body: { ...request, outcome } },
      { path: "/v1/jobs", body: { ...request, outcome } },
      { path: "/v1/jobs", body: request },
    ]);
  });

  it.skipIf(!FFMPEG_TOOLS)("sends an outcome contract to a runtime: a met one completes with its outcome section, an unmet one ends the job failed with a partial receipt", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const met: OutcomeContract = { requirements: { format: "image/png", resolution: { width: 64, height: 36 }, aspectRatio: "16:9" }, semantic: { evaluator: "mock" } };

    const validated = await client.operations.validate({ operation: "image.generate", params: IMAGE, outcome: met });
    expect(validated.provider).toBe("mock");
    expect((await client.operations.estimate({ operation: "image.generate", params: IMAGE, outcome: met })).estimate).toMatchObject({ status: "estimated" });

    const submitted = await client.jobs.submit({ operation: "image.generate", params: IMAGE, outcome: met });
    expect(submitted.job.request.outcome).toEqual(met);
    const job = await client.jobs.wait(submitted.job.id, { timeoutMs: 30_000 });
    expect(job.state).toBe("completed");
    const receipt = await client.receipts.forJob(job.id);
    expect(receiptSucceeded(receipt)).toBe(true);
    expect(receipt.outcome).toMatchObject({
      contract: met,
      stopReason: "outcome_met",
      verdicts: { execution: { status: "passed" }, integrity: { status: "passed" }, technical: { status: "passed" }, compliance: { status: "passed" } },
      semantic: { status: "passed", probabilistic: true, evaluator: { id: "mock" } },
    });
    expect(receipt.validation.semantic.status).toBe("performed");

    const unmet: OutcomeContract = { requirements: { aspectRatio: "1:1" }, attempts: { max: 2 } };
    const square = await client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, output: "square.png" }, outcome: unmet });
    const failed = await client.jobs.wait(square.job.id, { timeoutMs: 30_000 });
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe("OUTCOME_UNMET");
    expect(failed.outcome?.attempts.length).toBeGreaterThanOrEqual(1);
    const partial = await client.receipts.forJob(failed.id);
    expect(partial.status).toBe("partial");
    expect(receiptSucceeded(partial)).toBe(false);
    expect(partial.outcome?.verdicts.compliance.status).toBe("failed");
    expect(partial.outcome?.semantic.status).toBe("not_performed");

    // A malformed contract is a USAGE_ERROR before anything runs.
    const refused = await apiError(client.jobs.submit({ operation: "image.generate", params: { ...IMAGE, output: "never.png" }, outcome: { requirements: { durationSeconds: { max: 3 } } } }));
    expect(refused).toMatchObject({ status: 400, code: "USAGE_ERROR" });
    expect((await client.jobs.list()).jobs).toHaveLength(2);
  });

  it("throws a VibeFrameApiError with status 401 and a code for a wrong or missing token", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const wrong = await apiError(createClient({ baseUrl: runtime.apiUrl, token: "not-the-token-0123456789abcdef" }).jobs.submit({ operation: "image.generate", params: IMAGE }));
    expect(wrong).toMatchObject({ status: 401, code: "RUNTIME_UNAUTHORIZED", retryable: false });
    expect(wrong.message).not.toContain(runtime.apiToken);
    const none = await apiError(createClient({ baseUrl: runtime.apiUrl }).capabilities.list());
    expect(none).toMatchObject({ status: 401, code: "RUNTIME_UNAUTHORIZED" });
    // Neither request reached the job store.
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    expect((await client.jobs.list()).jobs).toEqual([]);
  });

  it("reads the runtime's capabilities with the local concurrency it was started with, the same as runtime status reports, and no token", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box, ["--concurrency", "3", "--local-concurrency", "2"]);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });

    const capabilities = await client.runtimeCapabilities();
    expect(capabilities.localConcurrency).toEqual({ limit: 2, source: "option" });
    expect(typeof capabilities.ffmpeg.available).toBe("boolean");
    expect(typeof capabilities.ffprobe.available).toBe("boolean");
    expect(capabilities.cpuCount).toBeGreaterThanOrEqual(1);
    expect(capabilities.memory.totalBytes).toBeGreaterThan(0);
    expect(Array.isArray(capabilities.localEndpoints)).toBe(true);
    expect(JSON.stringify(capabilities)).not.toContain(runtime.apiToken);

    const status = await runCli(box, ["runtime", "status", "--state-dir", box.stateDir, "--json"]);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).not.toContain(runtime.apiToken);
    const reported = (JSON.parse(status.stdout) as { data: { running: boolean; capabilities: typeof capabilities } }).data;
    expect(reported.running).toBe(true);
    expect(reported.capabilities.localConcurrency).toEqual(capabilities.localConcurrency);
    expect(reported.capabilities.cpuCount).toBe(capabilities.cpuCount);
    expect(reported.capabilities.ffmpeg).toEqual(capabilities.ffmpeg);
  });

  it("throws POLICY_DENIED with status 403 and data.rule for a policy refusal, and creates no job", async () => {
    const box = sandbox();
    const set = await runCli(box, ["policy", "set", "--allow-operations", "media.inspect", "--state-dir", box.stateDir, "--json"]);
    expect(set.code, set.stderr).toBe(0);
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });

    const denied = await apiError(client.jobs.submit({ operation: "image.generate", params: IMAGE }));
    expect(denied).toMatchObject({ status: 403, code: "POLICY_DENIED", data: { rule: "allowed_operations" } });
    expect(denied.message.length).toBeGreaterThan(0);
    expect((await client.jobs.list()).jobs).toEqual([]);
  });

  it("sends the approval token with jobs.approve only, and the API token with everything else", async () => {
    const seen: Array<{ path: string; authorization: string | null }> = [];
    const job = { id: "job-1", state: "queued" };
    const client = createClient({
      baseUrl: "http://127.0.0.1:9",
      token: "api-token-0123456789abcdef",
      approvalToken: "approval-token-0123456789abcdef",
      fetch: async (input, init) => {
        seen.push({ path: new URL(String(input)).pathname, authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ schemaVersion: "1", job }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
    });
    await client.jobs.approve("job-1");
    await client.jobs.get("job-1");
    await client.jobs.cancel("job-1");
    expect(seen).toEqual([
      { path: "/v1/jobs/job-1/approve", authorization: "Bearer approval-token-0123456789abcdef" },
      { path: "/v1/jobs/job-1", authorization: "Bearer api-token-0123456789abcdef" },
      { path: "/v1/jobs/job-1/cancel", authorization: "Bearer api-token-0123456789abcdef" },
    ]);
  });

  it("is refused with APPROVAL_NOT_ALLOWED when jobs.approve sends the API token", async () => {
    const box = sandbox();
    const runtime = await startRuntime(box);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const { job } = await client.jobs.submit({ operation: "image.generate", params: IMAGE });
    const refused = await apiError(client.jobs.approve(job.id));
    expect(refused).toMatchObject({ status: 403, code: "APPROVAL_NOT_ALLOWED" });
  });

  it("throws a typed error with the status for an error body that is not JSON", async () => {
    const error = await apiError(
      createClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }) }).jobs.get("job-1"),
    );
    expect(error).toMatchObject({ status: 502, code: "HTTP_ERROR", retryable: true });
  });
});

describe("the SDK on a job held open by the runtime fixture", () => {
  it("cancels a running job with jobs.cancel and waits for it to end cancelled", async () => {
    const box = sandbox();
    const gate = join(box.root, "gate");
    const runtime = await startFixture(box, gate);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });

    const { job } = await client.jobs.submit({ operation: "video.generate", params: { provider: "runway", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" } });
    // Wait until the provider holds it.
    for await (const event of client.jobs.subscribe(job.id)) if (event.state === "waiting_external") break;

    const cancelled = await client.jobs.cancel(job.id);
    expect(["cancel_requested", "cancelled"]).toContain(cancelled.state);
    const ended = await client.jobs.wait(job.id, { timeoutMs: 30_000 });
    expect(ended.state).toBe("cancelled");
    const again = await apiError(client.jobs.cancel(job.id));
    expect(again).toMatchObject({ status: 409 });
    writeFileSync(gate, "");
  });

  it("rejects jobs.wait with TIMEOUT when the job does not end in time, and the job keeps running", async () => {
    const box = sandbox();
    const runtime = await startFixture(box, join(box.root, "gate"));
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });
    const { job } = await client.jobs.submit({ operation: "video.generate", params: { provider: "runway", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" } });

    const timeout = await apiError(client.jobs.wait(job.id, { timeoutMs: 500 }));
    expect(timeout).toMatchObject({ code: "TIMEOUT", status: 0, data: { jobId: job.id } });
    expect((await client.jobs.get(job.id)).state).not.toBe("cancelled");
  });
});

describe("the SDK package boundary", () => {
  it("has no dependencies, and no source file outside the tests imports the CLI or the providers", () => {
    const pkg = JSON.parse(readFileSync(join(SDK_ROOT, "package.json"), "utf-8")) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies ?? {}).toEqual({});

    const sources = (readdirSync(join(SDK_ROOT, "src"), { recursive: true }) as string[])
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .map((file) => join(SDK_ROOT, "src", file));
    expect(sources.map((file) => relative(SDK_ROOT, file))).toContain(join("src", "client.ts"));
    const forbidden = /["']@vibeframe\/(cli|ai-providers)(\/[^"']*)?["']/;
    for (const file of sources) expect(forbidden.test(readFileSync(file, "utf-8")), relative(SDK_ROOT, file)).toBe(false);
  });
});
