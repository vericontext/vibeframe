/**
 * Secret redaction over the execution API, on the fake provider network.
 * With a fake OpenAI key in the runtime's environment and its log captured,
 * a successful job, a failing job whose fake upstream answer echoes the key
 * back, a request without the token, one with a wrong token and a request
 * that fails validation leave the key and the API token in no response
 * body or header (JSON, SSE and downloads alike), no log line, no job
 * event and no receipt. The failing job proves the source defense: the
 * provider saw the key and echoed it, yet the job's error holds only
 * `[REDACTED]`. A key a client puts in a request itself is redacted from
 * what the API sends back.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Job } from "../jobs/store.js";
import { TEST_API_TOKEN, openStream, startApiRuntime, type ApiResponse, type ApiRuntime } from "../testing/api-runtime.js";
import { FAKE_PNG, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { REDACTED } from "../utils/redact.js";

const KEY = "sk-fake-redaction-key-0123456789abcdef";
const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY", "ANTHROPIC_API_KEY"];

let api: ApiRuntime;
let net: FakeProviderNetwork;
let lines: string[];
const savedEnv = { ...process.env };

beforeEach(async () => {
  for (const name of KEY_VARS) delete process.env[name];
  process.env.OPENAI_API_KEY = KEY;
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  // OpenAI images: a prompt that asks for it fails the way a provider rejects a key, echoing it back.
  net.on("POST", "api.openai.com", /^\/v1\/images\/generations$/, (req) => {
    const prompt = String((req.body as { prompt?: unknown } | undefined)?.prompt ?? "");
    if (prompt.includes("reject")) {
      const auth = req.headers.authorization ?? "";
      return jsonResponse({ error: { message: `Incorrect API key provided: ${auth.replace(/^Bearer /, "")}. You sent "${auth}".`, code: "invalid_api_key" } }, 401);
    }
    return jsonResponse({ data: [{ b64_json: FAKE_PNG.toString("base64") }] });
  });
  net.install();
  lines = [];
  api = await startApiRuntime({ prefix: "vibe-api-redact-", log: (message) => lines.push(message) });
});

afterEach(async () => {
  await api.stop();
  net.uninstall();
  process.env = { ...savedEnv };
});

const image = (prompt: string, output: string) => ({ operation: "image.generate", params: { provider: "openai", prompt, output } });

/** Every place a secret could show in a response: status line aside, the headers and the body. */
function exposed(response: ApiResponse): string {
  return `${JSON.stringify(response.headers)}\n${response.text}`;
}

function expectAbsent(where: string, text: string): void {
  expect(text.includes(KEY), `${where} holds the provider key`).toBe(false);
  expect(text.includes(encodeURIComponent(KEY)), `${where} holds the URL-encoded provider key`).toBe(false);
  expect(text.includes(Buffer.from(KEY).toString("base64")), `${where} holds the base64 provider key`).toBe(false);
  expect(text.includes(TEST_API_TOKEN), `${where} holds the API token`).toBe(false);
}

describe("secret redaction over HTTP", () => {
  it("keeps the provider key and the API token out of responses, log lines, job events and receipts", async () => {
    const responses: Array<[string, ApiResponse]> = [];
    const record = async (label: string, pending: Promise<ApiResponse>) => {
      const response = await pending;
      responses.push([label, response]);
      return response;
    };

    const good = await record("submit ok", api.request("POST", "/v1/jobs", { body: image("a paper boat", "ok.png") }));
    expect(good.status, good.text).toBe(201);
    const bad = await record("submit rejected", api.request("POST", "/v1/jobs", { body: image("reject this key", "bad.png") }));
    expect(bad.status, bad.text).toBe(201);
    await api.runtime.engine.idle();

    const goodId = (good.json as { job: Job }).job.id;
    const badId = (bad.json as { job: Job }).job.id;
    const store = api.runtime.store;
    expect(store.getJob(goodId)?.state).toBe("completed");
    const failed = store.getJob(badId);
    expect(failed?.state).toBe("failed");

    // The provider was sent the key and echoed it; the job's error holds only the redaction mark.
    const sent = net.to("api.openai.com").map((req) => req.headers.authorization);
    expect(sent).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
    expect(JSON.stringify(failed?.error)).toContain(REDACTED);

    for (const id of [goodId, badId]) {
      await record(`get ${id}`, api.request("GET", `/v1/jobs/${id}`));
      await record(`events ${id}`, api.request("GET", `/v1/jobs/${id}/events`, { headers: { Accept: "application/json" } }));
      await record(`receipt ${id}`, api.request("GET", `/v1/jobs/${id}/receipt`));
      const stream = await openStream(api.url, `/v1/jobs/${id}/events`, { token: api.token });
      const frames = await stream.ended();
      expect(frames.length, `SSE frames of ${id}`).toBeGreaterThan(0);
      expectAbsent(`SSE of ${id}`, `${JSON.stringify(stream.response.headers)}\n${JSON.stringify(frames)}`);
    }
    const receipt = store.getJob(goodId)?.receipt;
    expect(receipt).toBeTruthy();
    if (receipt?.executionId) await record("receipt by id", api.request("GET", `/v1/receipts/${receipt.executionId}`));
    const output = store.getJob(goodId)?.artifacts[0];
    if (output) await record("download", api.request("GET", `/v1/artifacts/${output.hash.value}`));

    await record("list", api.request("GET", "/v1/jobs"));
    await record("health", api.request("GET", "/v1/health"));
    const missing = await record("no token", api.request("GET", "/v1/jobs", { token: null }));
    expect(missing.status).toBe(401);
    const wrong = await record("wrong token", api.request("GET", "/v1/jobs", { token: `${TEST_API_TOKEN}-wrong` }));
    expect(wrong.status).toBe(401);
    const invalid = await record("validation error", api.request("POST", "/v1/jobs", { body: { operation: "image.generate", params: { provider: "openai", output: "x.png" } } }));
    expect(invalid.status).toBe(400);

    for (const [label, response] of responses) expectAbsent(`response ${label}`, exposed(response));
    lines.forEach((line, i) => expectAbsent(`log line ${i}`, line));
    for (const job of store.listJobs()) {
      expectAbsent(`events of ${job.id}`, JSON.stringify(store.events(job.id)));
      expectAbsent(`receipt of ${job.id}`, JSON.stringify(job.receipt ?? null));
      expectAbsent(`job ${job.id}`, JSON.stringify(job));
    }
  });

  it("redacts a key a client put into a request from what the API sends back", async () => {
    const submitted = await api.request("POST", "/v1/jobs", { body: image(`a boat named ${KEY}`, "named.png") });
    expect(submitted.status, submitted.text).toBe(201);
    await api.runtime.engine.idle();
    const id = (submitted.json as { job: Job }).job.id;

    const fetched = await api.request("GET", `/v1/jobs/${id}`);

    expectAbsent("submit response", exposed(submitted));
    expectAbsent("job response", exposed(fetched));
    expect((fetched.json as { job: Job }).job.request.params.prompt).toBe(`a boat named ${REDACTED}`);
  });
});
