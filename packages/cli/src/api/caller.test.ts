/**
 * Caller context over the execution API, against an in-process runtime
 * with the mock provider (and, for a failed receipt, the fake provider
 * network): `caller` on `POST /v1/jobs` comes back byte-for-byte from the
 * submit answer, the job and the listing; a malformed one is a structured
 * 400 that creates no job; the M5 forms (no caller, top-level
 * `correlationId` only) still work, and the two correlation ids must agree.
 * `GET /v1/jobs?correlationId=` lists exactly the matching jobs and
 * composes with state and paging. Every event of a job (SSE, JSON list,
 * resumed stream) carries its caller context, and so does its receipt on
 * both receipt routes, with the runtime's id from health, for a completed
 * and a failed job, valid against the committed receipt schema. The
 * context is opaque: it changes no decision, estimate or output and names
 * no file.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

import type { Receipt } from "../execution/contract.js";
import { hashJobRequest, type Job, type JobEvent } from "../jobs/store.js";
import { openStream, startApiRuntime, type ApiResponse, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";

const SCHEMA = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json");
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(readFileSync(SCHEMA, "utf-8")) as Record<string, unknown>);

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

/** Values a caller may hold that the runtime must neither trip on nor interpret. */
const CALLER = {
  application: "Studio App 2 (beta)",
  correlationId: "corr ü/../42\nnext line",
  externalProjectRef: "https://example.test/projects/7?x=1&y=../../etc",
};

const mockImage = (output: string, extra: Record<string, unknown> = {}) => ({
  operation: "image.generate",
  params: { provider: "mock", prompt: "a title card", width: 48, height: 24, output, ...extra },
});

function data<T = Record<string, unknown>>(response: ApiResponse): T {
  if (!response.json) throw new Error(`not JSON (${response.status}): ${response.text}`);
  return response.json as T;
}

function errorOf(response: ApiResponse): { code: string; message: string; exitCode: number } {
  const body = data<{ error?: { code: string; message: string; exitCode: number } }>(response);
  if (!body.error) throw new Error(`no error in ${response.status}: ${response.text}`);
  return body.error;
}

async function submit(body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ status: number; job: Job; replay: boolean; text: string }> {
  const response = await api!.request("POST", "/v1/jobs", { body, headers });
  if (response.status !== 201 && response.status !== 200) throw new Error(`submit ${response.status}: ${response.text}`);
  const { job, replay } = data<{ job: Job; replay: boolean }>(response);
  return { status: response.status, job, replay, text: response.text };
}

async function list(query: string): Promise<{ jobs: Job[]; nextCursor: string | null }> {
  const response = await api!.request("GET", `/v1/jobs${query}`);
  expect(response.status, response.text).toBe(200);
  return data<{ jobs: Job[]; nextCursor: string | null }>(response);
}

/** Every job of a filtered listing, walking the pages with `limit`. */
async function listAll(query: string, limit: number): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const page = await list(`?${query}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    expect(page.jobs.length).toBeLessThanOrEqual(limit);
    ids.push(...page.jobs.map((job) => job.id));
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor !== null && pages < 20);
  return { ids, pages };
}

const byCorrelation = (value: string) => `correlationId=${encodeURIComponent(value)}`;

/** The exact JSON text of a value, so key order and every character count. */
const exact = (value: unknown) => JSON.stringify(value);

describe("caller context on submission", () => {
  it("stores the caller object and returns it byte-for-byte from the submit answer, the job and the listing", async () => {
    api = await startApiRuntime();
    const { status, job, text } = await submit({ ...mockImage("card.png"), caller: CALLER });
    expect(status).toBe(201);
    expect(exact(job.caller)).toBe(exact(CALLER));
    expect(text).toContain(exact(CALLER));
    // The caller's correlation id is the job's when no top-level one is sent.
    expect(job.correlationId).toBe(CALLER.correlationId);
    await api.runtime.engine.idle();

    const got = await api.request("GET", `/v1/jobs/${job.id}`);
    expect(exact(data<{ job: Job }>(got).job.caller)).toBe(exact(CALLER));
    expect(got.text).toContain(exact(CALLER));
    const listed = await api.request("GET", "/v1/jobs");
    expect(exact(data<{ jobs: Job[] }>(listed).jobs.find((j) => j.id === job.id)?.caller)).toBe(exact(CALLER));
    expect(listed.text).toContain(exact(CALLER));

    // Partial contexts are kept as they are, in the order given.
    const partial = { externalProjectRef: "proj-9", application: "app" };
    const second = await submit({ ...mockImage("card-2.png"), caller: partial });
    expect(exact(second.job.caller)).toBe(exact(partial));
    expect(second.job.correlationId).toBeUndefined();
  });

  it("refuses an invalid caller with a structured 400 and creates no job", async () => {
    api = await startApiRuntime();
    const invalid: Array<[string, unknown]> = [
      ["a string", "studio"],
      ["an array", [CALLER.application]],
      ["null", null],
      ["a number", 7],
      ["a non-string field", { application: 7 }],
      ["an object field", { correlationId: { id: "x" } }],
      ["an empty field", { application: "" }],
      ["an over-long field", { externalProjectRef: "x".repeat(257) }],
      ["an unknown field", { ...CALLER, tenant: "acme" }],
    ];
    for (const [label, caller] of invalid) {
      const response = await api.request("POST", "/v1/jobs", { body: { ...mockImage("card.png"), caller } });
      expect(response.status, label).toBe(400);
      expect(errorOf(response), label).toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
      expect(api.runtime.store.listJobs(), label).toHaveLength(0);
    }
    // The longest allowed field is accepted.
    const longest = await submit({ ...mockImage("card.png"), caller: { externalProjectRef: "x".repeat(256) } });
    expect(longest.job.caller?.externalProjectRef).toHaveLength(256);
    expect(api.runtime.store.listJobs()).toHaveLength(1);
  });

  it("still accepts the M5 forms: no caller, and a top-level correlationId alone", async () => {
    api = await startApiRuntime();
    const plain = await submit(mockImage("plain.png"));
    expect(plain.status).toBe(201);
    expect(plain.job.caller).toBeUndefined();
    expect(plain.job.correlationId).toBeUndefined();
    expect("caller" in plain.job).toBe(false);

    const legacy = await submit({ ...mockImage("legacy.png"), correlationId: "order-42" });
    expect(legacy.status).toBe(201);
    expect(legacy.job.correlationId).toBe("order-42");
    expect(legacy.job.caller).toBeUndefined();
    expect((await list(`?${byCorrelation("order-42")}`)).jobs.map((j) => j.id)).toEqual([legacy.job.id]);
    await api.runtime.engine.idle();
    expect(api.runtime.store.getJob(plain.job.id)?.state).toBe("completed");
    expect(api.runtime.store.getJob(legacy.job.id)?.state).toBe("completed");
  });

  it("treats the top-level correlationId as an alias: the same value in both is accepted, different values are a 400", async () => {
    api = await startApiRuntime();
    const both = await submit({ ...mockImage("both.png"), correlationId: "c-1", caller: { application: "app", correlationId: "c-1" } });
    expect(both.job.correlationId).toBe("c-1");
    expect(exact(both.job.caller)).toBe(exact({ application: "app", correlationId: "c-1" }));

    const differ = await api.request("POST", "/v1/jobs", { body: { ...mockImage("differ.png"), correlationId: "c-1", caller: { correlationId: "c-2" } } });
    expect(differ.status).toBe(400);
    expect(errorOf(differ).code).toBe("USAGE_ERROR");
    expect(errorOf(differ).message).toContain("caller.correlationId");
    expect(api.runtime.store.listJobs()).toHaveLength(1);

    // A top-level id with a caller context that has none: the job's correlation id is the top-level one, the caller stays as sent.
    const mixed = await submit({ ...mockImage("mixed.png"), correlationId: "c-3", caller: { application: "app" } });
    expect(mixed.job.correlationId).toBe("c-3");
    expect(exact(mixed.job.caller)).toBe(exact({ application: "app" }));
  });

  it("replays an idempotent submission with the first caller context, whatever the replay sends", async () => {
    api = await startApiRuntime();
    const first = await submit({ ...mockImage("card.png"), caller: CALLER }, { "Idempotency-Key": "key-caller" });
    expect(first).toMatchObject({ status: 201, replay: false });
    const replay = await submit({ ...mockImage("card.png"), caller: { application: "another app", correlationId: "other" } }, { "Idempotency-Key": "key-caller" });
    expect(replay).toMatchObject({ status: 200, replay: true });
    expect(replay.job.id).toBe(first.job.id);
    expect(exact(replay.job.caller)).toBe(exact(CALLER));
    expect(replay.job.correlationId).toBe(CALLER.correlationId);
    const without = await submit(mockImage("card.png"), { "Idempotency-Key": "key-caller" });
    expect(without.job.id).toBe(first.job.id);
    expect(exact(without.job.caller)).toBe(exact(CALLER));
    expect(api.runtime.store.listJobs()).toHaveLength(1);
  });
});

describe("listing by correlation id", () => {
  it("returns exactly the matching jobs, none for an unknown id, and composes with state, limit and cursor", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    api = await startApiRuntime({
      concurrency: 1,
      hooks: {
        beforeRun: async (job) => {
          if (job.request.params.output === "held.png") await gate;
        },
      },
    });
    const a: string[] = [];
    const b: string[] = [];
    // The held job occupies the one slot, so the others stay queued until it is released.
    a.push((await submit({ ...mockImage("held.png"), caller: { correlationId: "corr-A" } })).job.id);
    for (let i = 0; i < 4; i++) a.push((await submit({ ...mockImage(`a-${i}.png`), caller: { application: "app", correlationId: "corr-A" } })).job.id);
    b.push((await submit({ ...mockImage("b-0.png"), correlationId: "corr-B" })).job.id);
    b.push((await submit({ ...mockImage("b-1.png"), caller: { correlationId: "corr-B" } })).job.id);
    const none = (await submit(mockImage("none.png"))).job.id;

    expect((await list(`?${byCorrelation("corr-A")}`)).jobs.map((j) => j.id)).toEqual(a);
    expect((await list(`?${byCorrelation("corr-B")}`)).jobs.map((j) => j.id)).toEqual(b);
    expect((await list(`?${byCorrelation("corr-unknown")}`)).jobs).toEqual([]);
    // A correlation id is compared exactly: no prefix, case or trimming match.
    expect((await list(`?${byCorrelation("corr-")}`)).jobs).toEqual([]);
    expect((await list(`?${byCorrelation("CORR-A")}`)).jobs).toEqual([]);
    expect((await list(`?${byCorrelation(" corr-A")}`)).jobs).toEqual([]);
    expect((await list("")).jobs.map((j) => j.id)).toContain(none);

    // With a state filter: the held job runs, the rest of corr-A is queued.
    expect((await list(`?${byCorrelation("corr-A")}&state=running`)).jobs.map((j) => j.id)).toEqual([a[0]]);
    expect((await list(`?${byCorrelation("corr-A")}&state=queued`)).jobs.map((j) => j.id)).toEqual(a.slice(1));
    expect((await list(`?${byCorrelation("corr-B")}&state=running`)).jobs).toEqual([]);

    // Across pages: each matching job exactly once, and nothing else.
    const paged = await listAll(byCorrelation("corr-A"), 2);
    expect(paged.pages).toBe(3);
    expect(paged.ids).toEqual(a);
    const pagedQueued = await listAll(`${byCorrelation("corr-A")}&state=queued`, 3);
    expect(pagedQueued.ids).toEqual(a.slice(1));
    expect(pagedQueued.pages).toBe(2);

    release();
    await api.runtime.engine.idle();
    expect((await list(`?${byCorrelation("corr-A")}&state=completed`)).jobs.map((j) => j.id)).toEqual(a);
    expect((await list(`?${byCorrelation("corr-B")}&state=completed,failed`)).jobs.map((j) => j.id)).toEqual(b);
  });
});

describe("caller context on events", () => {
  it("attaches the caller to every SSE frame (live and replayed), to the JSON list, and to the frames after a resume", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    api = await startApiRuntime({
      hooks: {
        beforeRun: async (job) => {
          if (job.request.params.output === "held.png") await gate;
        },
      },
    });
    const { job } = await submit({ ...mockImage("held.png"), caller: CALLER });
    const live = await openStream(api.url, `/v1/jobs/${job.id}/events`, { token: api.token });
    await live.waitFor(1);
    release();
    const frames = await live.ended();
    expect(frames.length).toBeGreaterThanOrEqual(3);
    const events = frames.map((frame) => JSON.parse(frame.data ?? "{}") as JobEvent & { caller?: unknown });
    for (const event of events) expect(exact(event.caller)).toBe(exact(CALLER));
    expect(events.at(-1)?.state).toBe("completed");

    // Replayed after the job ended: the same frames, each with the caller.
    const replayed = await (await openStream(api.url, `/v1/jobs/${job.id}/events`, { token: api.token })).ended();
    expect(replayed.map((frame) => frame.id)).toEqual(frames.map((frame) => frame.id));
    for (const frame of replayed) expect(exact((JSON.parse(frame.data ?? "{}") as { caller?: unknown }).caller)).toBe(exact(CALLER));

    // Resumed with Last-Event-ID: only the later frames, each with the caller.
    const resumeAfter = frames[0].id ?? "";
    const resumed = await (await openStream(api.url, `/v1/jobs/${job.id}/events`, { token: api.token, headers: { "Last-Event-ID": resumeAfter } })).ended();
    expect(resumed.map((frame) => frame.id)).toEqual(frames.slice(1).map((frame) => frame.id));
    expect(resumed.length).toBeGreaterThan(0);
    for (const frame of resumed) expect(exact((JSON.parse(frame.data ?? "{}") as { caller?: unknown }).caller)).toBe(exact(CALLER));

    // The JSON list, whole and resumed.
    const listed = data<{ events: Array<JobEvent & { caller?: unknown }> }>(await api.request("GET", `/v1/jobs/${job.id}/events`, { headers: { Accept: "application/json" } })).events;
    expect(listed.map((event) => String(event.seq))).toEqual(frames.map((frame) => frame.id));
    for (const event of listed) expect(exact(event.caller)).toBe(exact(CALLER));
    const listedAfter = data<{ events: Array<JobEvent & { caller?: unknown }> }>(
      await api.request("GET", `/v1/jobs/${job.id}/events?lastEventId=${resumeAfter}`, { headers: { Accept: "application/json" } }),
    ).events;
    expect(listedAfter.map((event) => String(event.seq))).toEqual(frames.slice(1).map((frame) => frame.id));
    for (const event of listedAfter) expect(exact(event.caller)).toBe(exact(CALLER));

    // The journal itself holds the events without it: the caller is attached as they are served.
    for (const event of api.runtime.store.events(job.id)) expect("caller" in event).toBe(false);
  });

  it("sends no caller on the events of a job submitted without one", async () => {
    api = await startApiRuntime();
    const { job } = await submit({ ...mockImage("plain.png"), correlationId: "only-top-level" });
    await api.runtime.engine.idle();
    const frames = await (await openStream(api.url, `/v1/jobs/${job.id}/events`, { token: api.token })).ended();
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) expect("caller" in (JSON.parse(frame.data ?? "{}") as object)).toBe(false);
    const listed = data<{ events: object[] }>(await api.request("GET", `/v1/jobs/${job.id}/events`, { headers: { Accept: "application/json" } })).events;
    for (const event of listed) expect("caller" in event).toBe(false);
  });
});

describe("caller context and runtime identity on receipts", () => {
  async function receiptsOf(job: Job): Promise<Receipt> {
    const byJob = await api!.request("GET", `/v1/jobs/${job.id}/receipt`);
    expect(byJob.status, byJob.text).toBe(200);
    const fromJob = data<{ jobId: string; receipt: Receipt }>(byJob);
    expect(fromJob.jobId).toBe(job.id);
    const byExecution = await api!.request("GET", `/v1/receipts/${encodeURIComponent(fromJob.receipt.executionId)}`);
    expect(byExecution.status, byExecution.text).toBe(200);
    const fromExecution = data<{ jobId: string; receipt: Receipt }>(byExecution);
    expect(fromExecution).toEqual(fromJob);
    for (const receipt of [fromJob.receipt, fromExecution.receipt]) {
      const valid = validateReceipt(receipt);
      expect(validateReceipt.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
    }
    return fromJob.receipt;
  }

  it("carries the caller verbatim and the runtime id from health, for a completed and a failed job, valid against the schema", async () => {
    Object.assign(process.env, { OPENAI_API_KEY: "test-openai-caller", VIBE_TAKES: "off" });
    net = createFakeProviderNetwork();
    net.install();
    api = await startApiRuntime();
    const health = data<{ runtimeId: string }>(await api.request("GET", "/v1/health"));
    expect(health.runtimeId).toMatch(/^rt_[0-9a-f]{32}$/);
    expect(health.runtimeId).toBe(api.runtime.runtimeId);

    const completed = await submit({ ...mockImage("done.png"), caller: CALLER });
    // The fake provider answers with a 1x1 image, so a 1024x1024 request fails technical validation: a failed receipt.
    const failedCaller = { correlationId: "fail-1", externalProjectRef: "C:\\projects\\x" };
    const failing = await submit({ operation: "image.generate", params: { provider: "openai", prompt: "a kite", size: "1024x1024", output: "big.png" }, caller: failedCaller });
    await api.runtime.engine.idle();
    expect(api.runtime.store.getJob(completed.job.id)?.state).toBe("completed");
    expect(api.runtime.store.getJob(failing.job.id)?.state).toBe("failed");

    const done = await receiptsOf(completed.job);
    expect(done.status).toBe("completed");
    expect(done.caller).toEqual(CALLER);
    expect(exact(done.caller)).toBe(exact(CALLER));
    expect(done.runtime).toEqual({ id: health.runtimeId });
    expect(done.jobId).toBe(completed.job.id);

    const failed = await receiptsOf(failing.job);
    expect(failed.status).toBe("failed");
    expect(failed.error?.code).toBe("VALIDATION_FAILED");
    expect(exact(failed.caller)).toBe(exact(failedCaller));
    expect(failed.runtime).toEqual({ id: health.runtimeId });

    // A job without caller context has a receipt with the runtime and no caller.
    const plain = await submit(mockImage("plain.png"));
    await api.runtime.engine.idle();
    const plainReceipt = await receiptsOf(plain.job);
    expect("caller" in plainReceipt).toBe(false);
    expect(plainReceipt.runtime).toEqual({ id: health.runtimeId });
  });
});

describe("caller context is opaque", () => {
  /** Every file and directory name under `dir`. */
  function namesUnder(dir: string): string[] {
    const names: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      names.push(entry.name);
      if (entry.isDirectory()) names.push(...namesUnder(join(dir, entry.name)));
    }
    return names;
  }

  it("gives the same decision, estimate and output with and without path-like caller values, and names no file after them", async () => {
    api = await startApiRuntime();
    const marker = "caller-marker-5d1e";
    const pathLike = {
      application: `../../${marker}-app`,
      correlationId: `/${marker}-abs/../x`,
      externalProjectRef: `file:///${marker}-ref/project.json`,
    };
    const request = mockImage("same.png", { prompt: "the same card" });
    const withCaller = await submit({ ...request, caller: pathLike });
    const without = await submit(request);
    await api.runtime.engine.idle();

    const a = api.runtime.store.getJob(withCaller.job.id)!;
    const b = api.runtime.store.getJob(without.job.id)!;
    expect(a.state).toBe("completed");
    expect(b.state).toBe("completed");
    expect(a.policy).toEqual(b.policy);
    expect(a.estimate).toEqual(b.estimate);
    // Each job runs in its own workspace; apart from it the two requests hash the same, caller or not.
    expect(hashJobRequest({ ...a.request, cwd: b.request.cwd })).toBe(b.requestHash);
    expect(a.receipt?.accounting).toEqual(b.receipt?.accounting);
    expect(a.receipt?.cost).toEqual(b.receipt?.cost);
    expect(a.receipt?.request).toEqual(b.receipt?.request);
    const hashOf = (job: Job) => job.receipt?.outputs[0]?.hash.value;
    expect(hashOf(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOf(a)).toBe(hashOf(b));
    // The output went to the job's own workspace, under the name the params gave, not anywhere a caller value points.
    expect(a.receipt?.outputs[0]?.path).toBe(join(a.request.cwd, "same.png"));

    for (const name of namesUnder(api.root)) expect(name.includes(marker), name).toBe(false);
    expect(existsSync(`/${marker}-abs`)).toBe(false);
    expect(existsSync(resolve(api.root, "..", "..", `${marker}-app`))).toBe(false);
  });
});
