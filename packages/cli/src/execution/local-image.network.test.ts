/**
 * The local image endpoint (an OpenAI-compatible model server on this
 * machine) as the `local` provider of image.generate, against a simulated
 * endpoint: a loopback server answers the reachability probe (which uses
 * node:http, not fetch) and a fake-network route on the same host answers
 * the adapter's generation call. "Down" is a loopback port nothing listens
 * on, with a route that throws a network error should anything get past the
 * probe. Cloud keys are placeholders; no paid call is possible.
 *
 * - The capability listing shows `local` only while a valid endpoint is configured.
 * - A run writes the image and its receipt says provider local, cost zero, with the routing decision.
 * - local_only with cloud keys runs on `local`, and no cloud host gets a request.
 * - prefer_local picks it, and goes to the cloud only when it is down, saying so.
 * - local_only with the endpoint down fails naming the unavailable backend, as a request and as a durable job, with zero cloud requests.
 * - No part of the endpoint URL but its origin reaches a decision, a receipt or a listing.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { IMAGE_GENERATOR_PROVIDERS } from "@vibeframe/ai-providers";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { StructuredError } from "../commands/output.js";
import { openJobStore, type JobStore } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { createJobEngine, type JobEngine } from "../runtime/engine.js";
import { FAKE_PNG, createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { detectMime } from "./artifacts.js";
import { LOCAL_IMAGE_PROVIDER, getCapability, listCapabilities } from "./capabilities.js";
import type { ExecutionContext, ExecutionRequest, Receipt } from "./contract.js";
import { estimateOperation, executeOperation, prepareOperation, validateOperation } from "./execute.js";
import { LOCAL_IMAGE_ENDPOINT_ENV } from "./local-endpoints.js";
import type { RoutingDecision, RoutingRequest } from "./routing.js";

const KEYS: Record<string, string> = { openai: "OPENAI_API_KEY", gemini: "GOOGLE_API_KEY", grok: "XAI_API_KEY" };
const CLOUD_HOSTS: Record<string, string> = { openai: "api.openai.com", gemini: "generativelanguage.googleapis.com", grok: "api.x.ai" };
const GENERATIONS = /^\/v1\/images\/generations$/;

const SCHEMA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution");
const ajv = new Ajv2020({ strict: true, allErrors: true });
const validateCapability = ajv.compile(JSON.parse(readFileSync(join(SCHEMA_DIR, "capability.schema.json"), "utf-8")) as Record<string, unknown>);
const validateReceipt = ajv.compile(JSON.parse(readFileSync(join(SCHEMA_DIR, "receipt.schema.json"), "utf-8")) as Record<string, unknown>);

let root: string;
let cwd: string;
let stateDir: string;
let ctx: ExecutionContext;
let net: FakeProviderNetwork;
const servers: Server[] = [];
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-local-image-"));
  cwd = join(root, "project");
  mkdirSync(cwd);
  stateDir = join(root, "state");
  ctx = { cwd, via: "cli", stateDir };
  for (const name of Object.values(KEYS)) process.env[name] = `test-${name.toLowerCase()}`;
  process.env.VIBE_TAKES = "off";
  delete process.env[LOCAL_IMAGE_ENDPOINT_ENV];
  net = createFakeProviderNetwork();
  net.install();
});

afterEach(async () => {
  net.uninstall();
  process.env = { ...savedEnv };
  for (const server of servers.splice(0)) await stop(server);
  rmSync(root, { recursive: true, force: true });
});

async function stop(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

/** A simulated endpoint that is up: a loopback server for the probe, and a fake-network route that generates. */
async function endpointUp(): Promise<{ host: string; origin: string; server: Server }> {
  const server = createServer((_req, res) => res.writeHead(404).end());
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  net.on("POST", host, GENERATIONS, () => jsonResponse({ data: [{ b64_json: FAKE_PNG.toString("base64") }] }));
  return { host, origin: `http://${host}`, server };
}

/** A simulated endpoint that is down: nothing listens on the port, and its route fails as a refused connection would. */
async function endpointDown(): Promise<{ host: string; origin: string }> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((done) => server.close(() => done()));
  net.on("POST", host, GENERATIONS, () => {
    throw new TypeError("fetch failed: connect ECONNREFUSED");
  });
  return { host, origin: `http://${host}` };
}

function configure(url: string): void {
  process.env[LOCAL_IMAGE_ENDPOINT_ENV] = url;
}

const image = (params: Record<string, unknown>, routing?: RoutingRequest): ExecutionRequest => ({
  operation: "image.generate",
  params: { prompt: "a title card", output: "card.png", ...params },
  ...(routing ? { routing } : {}),
});

function receiptOf(result: Awaited<ReturnType<typeof executeOperation>>): Receipt {
  if (!result.ok) throw new Error(`expected a receipt, got ${result.failure.code}: ${result.failure.error}`);
  return result.receipt;
}

/** The refusal of execute, validate and prepare (the job submit path), asserting they agree and nothing was sent or written. */
async function refused(request: ExecutionRequest): Promise<StructuredError> {
  const executed = await executeOperation(request, ctx);
  const validated = await validateOperation(request, ctx);
  const prepared = await prepareOperation(request, ctx);
  if (executed.ok || validated.ok || prepared.ok) throw new Error("expected every entry point to refuse");
  expect(validated.failure.code).toBe(executed.failure.code);
  expect(prepared.failure.code).toBe(executed.failure.code);
  expect(validated.failure.data?.routing).toEqual(executed.failure.data?.routing);
  expect(net.requests).toHaveLength(0);
  expect(readdirSync(cwd)).toEqual([]);
  return executed.failure;
}

const cloudRequests = () => net.requests.filter((req) => Object.values(CLOUD_HOSTS).includes(req.host));
const candidate = (decision: RoutingDecision, provider: string) => decision.candidates.find((c) => c.provider === provider)!;

function expectValidReceipt(receipt: unknown): void {
  const ok = validateReceipt(receipt);
  expect(validateReceipt.errors ?? []).toEqual([]);
  expect(ok).toBe(true);
}

describe("the capability listing", () => {
  it("lists the local provider only while a valid local image endpoint is configured", async () => {
    const ids = () => getCapability("image.generate")!.providers.map((p) => p.id);
    expect(ids()).not.toContain(LOCAL_IMAGE_PROVIDER);
    expect(getCapability("image.generate")!.parameters.properties.provider.description).not.toContain(LOCAL_IMAGE_PROVIDER);

    // Not a loopback host: never used, never listed.
    configure("http://192.0.2.10:7860");
    expect(ids()).not.toContain(LOCAL_IMAGE_PROVIDER);
    configure("not a url");
    expect(ids()).not.toContain(LOCAL_IMAGE_PROVIDER);

    const { origin } = await endpointDown();
    configure(origin);
    // Listed when configured, whether or not it answers: reachability is asked when a request is routed or run.
    const descriptor = getCapability("image.generate")!;
    expect(descriptor.providers.map((p) => p.id)).toEqual([...IMAGE_GENERATOR_PROVIDERS, LOCAL_IMAGE_PROVIDER, "mock"]);
    expect(descriptor.providers.find((p) => p.id === LOCAL_IMAGE_PROVIDER)).toEqual({
      id: "local",
      mock: false,
      location: "local",
      cost: "free",
      models: [],
      defaultModel: null,
      parameters: ["provider", "prompt", "output", "size"],
    });
    expect(descriptor.parameters.properties.provider.enum).toContain(LOCAL_IMAGE_PROVIDER);
    for (const capability of listCapabilities()) {
      expect(validateCapability(capability)).toBe(true);
    }
    // Other operations do not list it.
    expect(getCapability("video.generate")!.providers.map((p) => p.id)).not.toContain(LOCAL_IMAGE_PROVIDER);
    expect(net.requests).toHaveLength(0);
  });
});

describe("running on the local endpoint", () => {
  it("writes the image, and the receipt says provider local, cost zero, with the routing decision", async () => {
    const { host, origin } = await endpointUp();
    configure(origin);

    const receipt = receiptOf(await executeOperation(image({ provider: "local" }), ctx));
    expectValidReceipt(receipt);
    expect(receipt).toMatchObject({
      status: "completed",
      provider: "local",
      model: null,
      cost: { usd: 0, currency: "USD", basis: "none", verified: true },
      accounting: { cost: { status: "confirmed", usd: "0.00", basis: "none" } },
    });
    expect(receipt.takeId).toBeUndefined();
    expect(readFileSync(join(cwd, "card.png"))).toEqual(FAKE_PNG);
    expect(receipt.outputs[0]).toMatchObject({ mimeType: "image/png" });
    expect(receipt.routing).toMatchObject({ policy: "explicit", winner: { provider: "local", model: null, location: "local" } });
    expect(candidate(receipt.routing!, "local")).toMatchObject({ eligible: true, estimate: { status: "estimated", usd: "0.00", basis: "none" } });

    // Only the local endpoint was asked, for base64 output.
    expect(net.requests.map((req) => req.host)).toEqual([host]);
    expect(net.requests[0].body).toMatchObject({ prompt: "a title card", response_format: "b64_json" });
  });

  it("estimates a run on the local endpoint at exactly zero", async () => {
    configure((await endpointUp()).origin);
    const estimated = await estimateOperation(image({ provider: "local" }), ctx);
    if (!estimated.ok) throw new Error(estimated.failure.error);
    expect(estimated.estimate).toMatchObject({ provider: "local", model: null, location: "local", estimate: { status: "estimated", usd: "0.00" } });
    expect(net.requests).toHaveLength(0);
  });

  it("gives a failed receipt with the error kind when the endpoint fails the call", async () => {
    const { host, origin } = await endpointUp();
    net.on("POST", host, GENERATIONS, () => jsonResponse({ error: { message: "model not loaded" } }, 500));
    configure(origin);

    const receipt = receiptOf(await executeOperation(image({ provider: "local" }), ctx));
    expectValidReceipt(receipt);
    expect(receipt).toMatchObject({ status: "failed", provider: "local", cost: { usd: 0, basis: "none" }, error: { kind: "provider" } });
    expect(receipt.outputs).toEqual([]);
    expect(existsSync(join(cwd, "card.png"))).toBe(false);
    expect(cloudRequests()).toHaveLength(0);
  });

  it.skipIf(!ffmpegToolsAvailable())("writes the format the output names when the endpoint returns another, so the file matches its declared type", async () => {
    const jpeg = join(root, "card.jpg");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "png_pipe", "-i", "pipe:0", "-frames:v", "1", jpeg], { input: FAKE_PNG });
    const { host, origin } = await endpointUp();
    net.on("POST", host, GENERATIONS, () => jsonResponse({ data: [{ b64_json: readFileSync(jpeg).toString("base64") }] }));
    configure(origin);

    const asPng = receiptOf(await executeOperation(image({ provider: "local" }), ctx));
    expectValidReceipt(asPng);
    expect(asPng).toMatchObject({ status: "completed", outputs: [{ mimeType: "image/png" }] });
    expect(detectMime(readFileSync(join(cwd, "card.png")))).toBe("image/png");

    net.on("POST", host, GENERATIONS, () => jsonResponse({ data: [{ b64_json: FAKE_PNG.toString("base64") }] }));
    const asJpeg = receiptOf(await executeOperation(image({ provider: "local", output: "card.jpg" }), ctx));
    expectValidReceipt(asJpeg);
    expect(asJpeg).toMatchObject({ status: "completed", outputs: [{ mimeType: "image/jpeg" }] });
    expect(detectMime(readFileSync(join(cwd, "card.jpg")))).toBe("image/jpeg");
  });

  it("refuses a parameter the local provider does not take, before any request", async () => {
    configure((await endpointUp()).origin);
    const failure = await refused(image({ provider: "local", quality: "high" }));
    expect(failure.error).toContain('Parameter "quality" is not supported by provider "local"');
  });

  it("keeps the resolver's provider for a request with no routing member and no provider", async () => {
    configure((await endpointUp()).origin);
    const validated = await validateOperation(image({}), ctx);
    if (!validated.ok) throw new Error(validated.failure.error);
    expect(validated.validated.provider).not.toBe("local");
    expect(validated.validated.routing.policy).toBe("default");
    expect(candidate(validated.validated.routing, "local")).toMatchObject({ eligible: false, location: "local", reason: { code: "not_requested" } });
  });

  it("does not probe the local endpoint for a request with no routing member, which the resolver never sends there", async () => {
    const { server, origin } = await endpointUp();
    let probes = 0;
    server.on("request", () => probes++);
    configure(origin);

    for (const entry of [validateOperation, estimateOperation, prepareOperation]) {
      const result = await entry(image({}), ctx);
      if (!result.ok) throw new Error(result.failure.error);
    }
    expect(probes).toBe(0);

    // A routed request still asks whether the endpoint answers.
    const routed = await validateOperation(image({}, { execution: "prefer_local" }), ctx);
    if (!routed.ok) throw new Error(routed.failure.error);
    expect(routed.validated.provider).toBe("local");
    expect(probes).toBeGreaterThan(0);
  });
});

describe("placement with the local endpoint", () => {
  it("runs on local under local_only with cloud keys set, and no cloud host gets a request", async () => {
    const { host, origin } = await endpointUp();
    configure(origin);

    const receipt = receiptOf(await executeOperation(image({}, { execution: "local_only" }), ctx));
    expect(receipt).toMatchObject({ status: "completed", provider: "local", cost: { usd: 0 } });
    const routing = receipt.routing!;
    expect(routing.placement).toEqual({ requested: "local_only", policyLocalOnly: false, effective: "local_only" });
    expect(routing.winner).toEqual({ provider: "local", model: null, location: "local" });
    for (const provider of IMAGE_GENERATOR_PROVIDERS) expect(candidate(routing, provider).reason.code).toBe("placement");
    expect(cloudRequests()).toHaveLength(0);
    expect(net.requests.map((req) => req.host)).toEqual([host]);
  });

  it("runs a routed request on local under a localOnly policy", async () => {
    const { host, origin } = await endpointUp();
    configure(origin);
    const written = writePolicy(stateDir, { localOnly: true });
    if (!written.ok) throw new Error(written.failure.error);

    const receipt = receiptOf(await executeOperation(image({}, { policy: "cheapest" }), ctx));
    expect(receipt.provider).toBe("local");
    expect(receipt.routing!.placement).toEqual({ requested: null, policyLocalOnly: true, effective: "local_only" });
    expect(net.requests.map((req) => req.host)).toEqual([host]);
  });

  it("picks the local endpoint as the cheapest eligible candidate", async () => {
    configure((await endpointUp()).origin);
    const validated = await validateOperation(image({}, { policy: "cheapest" }), ctx);
    if (!validated.ok) throw new Error(validated.failure.error);
    expect(validated.validated.routing.winner).toEqual({ provider: "local", model: null, location: "local" });
    expect(net.requests).toHaveLength(0);
  });

  it("prefer_local picks the local endpoint while it is up and the cloud only when it is down, saying so", async () => {
    const up = await endpointUp();
    configure(up.origin);
    const local = receiptOf(await executeOperation(image({ output: "up.png" }, { execution: "prefer_local" }), ctx));
    expect(local.provider).toBe("local");
    expect(local.routing).toMatchObject({ placementFallback: false, winner: { provider: "local", location: "local" } });
    expect(cloudRequests()).toHaveLength(0);

    await stop(up.server);
    const down = await endpointDown();
    configure(down.origin);
    const cloud = receiptOf(await executeOperation(image({ output: "down.png" }, { execution: "prefer_local" }), ctx));
    expect(cloud.status).toBe("completed");
    const routing = cloud.routing!;
    expect(routing.placementFallback).toBe(true);
    expect(routing.winner?.location).toBe("remote");
    expect(routing.rule).toContain("no local candidate was eligible");
    expect(candidate(routing, "local")).toMatchObject({ eligible: false, reason: { code: "backend_unavailable" } });
    expect(candidate(routing, "local").reason.message).toContain(down.origin);
    expect(net.to(down.host)).toHaveLength(0);
    expect(new Set(cloudRequests().map((req) => req.host))).toEqual(new Set([CLOUD_HOSTS[routing.winner!.provider!]]));
  });
});

describe("a durable job on the local endpoint", () => {
  it("runs a local_only job on local to a zero-cost receipt that carries the decision validate returns", async () => {
    const { host, origin } = await endpointUp();
    configure(origin);
    const store: JobStore = openJobStore(stateDir);
    const engine: JobEngine = createJobEngine({ store, stateDir, concurrency: 2, pollIntervalMs: 1000 });
    try {
      const request = image({}, { execution: "local_only" });
      const validated = await validateOperation(request, ctx);
      if (!validated.ok) throw new Error(validated.failure.error);
      const submitted = await engine.submit({ operation: request.operation, params: request.params, cwd, via: "cli", routing: request.routing });
      if (!submitted.ok) throw new Error(`submit refused: ${submitted.failure.error}`);
      await engine.tick();
      await engine.idle();

      const job = store.getJob(submitted.job.id)!;
      expect(job.state).toBe("completed");
      expect(job).toMatchObject({ provider: "local", model: null, estimate: { status: "estimated", usd: "0.00" } });
      expect(job.routing).toEqual(validated.validated.routing);
      expectValidReceipt(job.receipt);
      expect(job.receipt).toMatchObject({ status: "completed", provider: "local", cost: { usd: 0, basis: "none" } });
      expect(job.receipt?.routing).toEqual(validated.validated.routing);
      expect(readFileSync(join(cwd, "card.png"))).toEqual(FAKE_PNG);
      expect(net.requests.map((req) => req.host)).toEqual([host]);
    } finally {
      engine.halt();
      store.close();
    }
  });

  it("moves a prefer_local job to the cloud when the local endpoint drops mid-call, since a local run cannot have billed", async () => {
    const { host, origin } = await endpointUp();
    net.on("POST", host, GENERATIONS, () => {
      throw new TypeError("fetch failed: socket hang up");
    });
    configure(origin);
    const store: JobStore = openJobStore(stateDir);
    const engine: JobEngine = createJobEngine({ store, stateDir, concurrency: 2, pollIntervalMs: 1000 });
    try {
      const submitted = await engine.submit({ operation: "image.generate", params: { prompt: "a title card", output: "card.png" }, cwd, via: "cli", routing: { execution: "prefer_local" } });
      if (!submitted.ok) throw new Error(`submit refused: ${submitted.failure.error}`);
      expect(submitted.job.provider).toBe("local");
      for (let i = 0; i < 4 && !["completed", "failed", "unknown_external_state"].includes(store.getJob(submitted.job.id)!.state); i++) {
        await engine.tick();
        await engine.idle();
      }

      const job = store.getJob(submitted.job.id)!;
      expect(job.state).toBe("completed");
      expect(job.provider).not.toBe("local");
      expect(job.routing?.fallback?.[0]).toMatchObject({ from: "local", kind: "network", outcome: "taken", to: job.provider });
      expect(net.to(host)).toHaveLength(1);
      expect(cloudRequests().map((req) => req.host)).toEqual([CLOUD_HOSTS[job.provider!]]);
    } finally {
      engine.halt();
      store.close();
    }
  });
});

describe("an unavailable local endpoint", () => {
  it("fails a local_only request naming the unavailable backend, with zero provider requests", async () => {
    const { origin } = await endpointDown();
    configure(origin);

    const failure = await refused(image({}, { execution: "local_only" }));
    expect(failure.code).toBe("NO_ELIGIBLE_PROVIDER");
    expect(failure.error).toContain("local: backend_unavailable");
    expect(failure.error).toContain(`The local image endpoint at ${origin} is not reachable.`);
    const routing = failure.data?.routing as RoutingDecision;
    expect(routing.winner).toBeNull();
    expect(candidate(routing, "local").reason).toEqual({ code: "backend_unavailable", message: `The local image endpoint at ${origin} is not reachable.` });
    for (const provider of IMAGE_GENERATOR_PROVIDERS) expect(candidate(routing, provider).reason.code).toBe("placement");
  });

  it("refuses a request that names local when its endpoint is down, and never replaces it with a cloud provider", async () => {
    const { origin } = await endpointDown();
    configure(origin);

    const routed = await refused(image({ provider: "local" }, { policy: "cheapest" }));
    expect(routed.error).toContain(`The local image endpoint at ${origin} is not reachable`);
    expect(routed.data?.backend).toEqual({ provider: "local", origin });
    expect((routed.data?.routing as RoutingDecision).winner).toBeNull();

    const named = await refused(image({ provider: "local" }));
    expect(named.error).toContain(`The local image endpoint at ${origin} is not reachable`);
  });

  it("refuses a durable local_only job at submit, and fails one whose endpoint went down before it ran, with zero provider requests", async () => {
    const store: JobStore = openJobStore(stateDir);
    const engine: JobEngine = createJobEngine({ store, stateDir, concurrency: 2, pollIntervalMs: 1000 });
    try {
      const down = await endpointDown();
      configure(down.origin);
      const submit = () => engine.submit({ operation: "image.generate", params: { prompt: "a title card", output: "card.png" }, cwd, via: "cli", routing: { execution: "local_only" } });

      const atSubmit = await submit();
      if (atSubmit.ok) throw new Error("expected the submit to be refused");
      expect(atSubmit.failure.code).toBe("NO_ELIGIBLE_PROVIDER");
      expect(candidate(atSubmit.failure.data?.routing as RoutingDecision, "local").reason.message).toContain(down.origin);
      expect(store.listJobs()).toHaveLength(0);

      // Accepted while the endpoint is up; it goes down before the job runs.
      const up = await endpointUp();
      configure(up.origin);
      const accepted = await submit();
      if (!accepted.ok) throw new Error(`submit refused: ${accepted.failure.error}`);
      expect(accepted.job.routing?.winner).toEqual({ provider: "local", model: null, location: "local" });
      await stop(up.server);
      await engine.tick();
      await engine.idle();

      const job = store.getJob(accepted.job.id)!;
      expect(job.state).toBe("failed");
      expect(job.error).toMatchObject({ code: "NO_ELIGIBLE_PROVIDER" });
      expect(job.error?.message).toContain(`local: backend_unavailable`);
      expect(job.error?.message).toContain(`The local image endpoint at ${up.origin} is not reachable.`);
      expect(net.requests).toHaveLength(0);
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      engine.halt();
      store.close();
    }
  });
});

describe("the endpoint URL stays private", () => {
  it("reports only the endpoint's origin in the listing, the decision and the receipt", async () => {
    const { host } = await endpointUp();
    configure(`http://local-user:s3cret-password@${host}/?token=s3cret-query-token#s3cret-fragment`);

    const listing = JSON.stringify(listCapabilities());
    const validated = await validateOperation(image({}, { execution: "local_only" }), ctx);
    if (!validated.ok) throw new Error(validated.failure.error);
    const receipt = receiptOf(await executeOperation(image({}, { execution: "local_only" }), ctx));
    expect(receipt.provider).toBe("local");
    expect(receipt.routing).toEqual(validated.validated.routing);

    for (const text of [listing, JSON.stringify(validated.validated), JSON.stringify(receipt)]) {
      expect(text).not.toContain("s3cret");
      expect(text).not.toContain("local-user");
    }
    // The adapter called the endpoint without the credentials or the query.
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0].url).toBe(`http://${host}/v1/images/generations`);
    expect(net.requests[0].headers.authorization).toBeUndefined();

    // A down endpoint's reason names the origin only.
    const down = await endpointDown();
    configure(`http://local-user:s3cret-password@${down.host}/?token=s3cret-query-token`);
    const failure = await validateOperation(image({ output: "other.png" }, { execution: "local_only" }), ctx);
    if (failure.ok) throw new Error("expected a down endpoint to be refused");
    expect(JSON.stringify(failure.failure)).not.toContain("s3cret");
    expect(JSON.stringify(failure.failure)).toContain(down.origin);
    expect(net.requests).toHaveLength(1);
  });
});
