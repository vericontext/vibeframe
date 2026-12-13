/**
 * One routing decision on every surface. The same request, policy and
 * provider keys give a deep-equal `routing` from the CLI (`vibe operation
 * validate|estimate --json`, run in process through the command), the MCP
 * tools (operation_validate, operation_estimate) and HTTP (`POST
 * /v1/operations/validate` and `/estimate`), twice each. A job submitted
 * over HTTP with that request stores the same decision, and so does its
 * receipt. A request no candidate can serve is refused with
 * NO_ELIGIBLE_PROVIDER and the same candidates and reasons on all three,
 * and nothing reaches the fake provider network or the job store.
 *
 * The providers are the real image adapters on the fake provider network
 * with placeholder keys; prices come from the catalog through the contract.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IMAGE_GENERATOR_PROVIDERS } from "@vibeframe/ai-providers";

import { operationCommand } from "../commands/operation.js";
import type { Receipt } from "../execution/contract.js";
import type { RoutingDecision, RoutingRequest } from "../execution/routing.js";
import type { Job } from "../jobs/store.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";

const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY", "ANTHROPIC_API_KEY"];
const IMAGE_KEYS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY"];

let api: ApiRuntime;
let cwd: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(async () => {
  for (const name of KEY_VARS) delete process.env[name];
  for (const name of IMAGE_KEYS) process.env[name] = `test-${name.toLowerCase()}`;
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  api = await startApiRuntime({ prefix: "vibe-routing-parity-" });
  cwd = join(api.root, "work");
  mkdirSync(cwd);
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  // The CLI and the MCP tools read the policy of the configured state directory: the runtime's.
  process.env.VIBEFRAME_RUNTIME_DIR = api.stateDir;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await api.stop();
  net.uninstall();
  process.env = { ...savedEnv };
});

type Which = "validate" | "estimate";

/** What a surface answered: its decision on success, or the refusal's code and decision. */
interface Answer {
  ok: boolean;
  code?: string;
  routing: RoutingDecision | undefined;
}

/**
 * `vibe operation <which> --json` in process. Both flags are given on
 * every call, so no option value is left over from an earlier parse.
 */
async function viaCli(which: Which, params: Record<string, unknown>, routing: RoutingRequest): Promise<Answer> {
  process.env.VIBE_JSON_OUTPUT = "1";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => void stdout.push(parts.map(String).join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void stderr.push(parts.map(String).join(" ")));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("process.exit");
  }) as never);
  try {
    await operationCommand.parseAsync([which, "image.generate", "--params", JSON.stringify(params), "--routing", JSON.stringify(routing)], { from: "user" }).catch((thrown: unknown) => {
      if (!(thrown instanceof Error && thrown.message === "process.exit")) throw thrown;
    });
  } finally {
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
    delete process.env.VIBE_JSON_OUTPUT;
  }
  const out = stdout.find((line) => line.trimStart().startsWith("{"));
  if (out) return { ok: true, routing: (JSON.parse(out) as { data: { routing: RoutingDecision } }).data.routing };
  const err = stderr.find((line) => line.trimStart().startsWith("{"));
  if (!err) throw new Error(`the CLI printed no JSON: ${[...stdout, ...stderr].join("\n")}`);
  const refused = JSON.parse(err) as { code: string; data?: { routing?: RoutingDecision } };
  return { ok: false, code: refused.code, routing: refused.data?.routing };
}

async function viaMcp(which: Which, params: Record<string, unknown>, routing: RoutingRequest): Promise<Answer> {
  const response = await buildMcpDispatcher(manifest)(`operation_${which}`, { operation: "image.generate", params, routing });
  const result = JSON.parse(response.content[0].text) as { success: boolean; code?: string; routing?: RoutingDecision; data?: { routing?: RoutingDecision } };
  return result.success ? { ok: true, routing: result.routing } : { ok: false, code: result.code, routing: result.data?.routing };
}

async function viaHttp(which: Which, params: Record<string, unknown>, routing: RoutingRequest): Promise<Answer> {
  const response = await api.request("POST", `/v1/operations/${which}`, { body: { operation: "image.generate", params, routing } });
  const body = response.json as { validated?: { routing: RoutingDecision }; estimate?: { routing: RoutingDecision }; error?: { code: string; data?: { routing?: RoutingDecision } } };
  if (response.status === 200) return { ok: true, routing: (which === "validate" ? body.validated : body.estimate)?.routing };
  return { ok: false, code: body.error?.code, routing: body.error?.data?.routing };
}

/** Every surface's answer for `which`, each asked twice. */
async function everySurface(which: Which, params: Record<string, unknown>, routing: RoutingRequest): Promise<Record<string, Answer>> {
  const answers: Record<string, Answer> = {};
  for (const run of [1, 2]) {
    answers[`cli ${run}`] = await viaCli(which, params, routing);
    answers[`mcp ${run}`] = await viaMcp(which, params, routing);
    answers[`http ${run}`] = await viaHttp(which, params, routing);
  }
  return answers;
}

const params = { prompt: "a title card", output: "card.png" };

describe("routing parity over the CLI, MCP and HTTP", () => {
  it("gives a deep-equal decision from validate and estimate on every surface, on repeated runs, and the same on a job and its receipt", async () => {
    const routing: RoutingRequest = { policy: "cheapest", execution: "cloud_only" };
    const validated = await everySurface("validate", params, routing);
    const estimated = await everySurface("estimate", params, routing);
    const reference = validated["cli 1"].routing;
    if (!reference) throw new Error("expected a routing decision from vibe operation validate");
    expect(reference).toMatchObject({ version: "1", operation: "image.generate", policy: "cheapest", placement: { requested: "cloud_only", effective: "cloud_only" } });
    expect(reference.candidates.map((candidate) => candidate.provider)).toEqual([...IMAGE_GENERATOR_PROVIDERS, "mock"]);
    expect(reference.winner?.location).toBe("remote");
    for (const [surface, answer] of Object.entries({ ...prefixed("validate", validated), ...prefixed("estimate", estimated) })) {
      expect(answer.ok, surface).toBe(true);
      expect(answer.routing, surface).toEqual(reference);
      expect(JSON.stringify(answer.routing), surface).toBe(JSON.stringify(reference));
    }
    expect(net.requests).toHaveLength(0);

    // A job submitted over HTTP with the same request stores the decision validate returned, and so does its receipt.
    const submitted = await api.request("POST", "/v1/jobs", { body: { operation: "image.generate", params, routing } });
    expect(submitted.status).toBe(201);
    const id = (submitted.json as { job: Job }).job.id;
    expect((submitted.json as { job: Job }).job.routing).toEqual(reference);
    await api.runtime.engine.idle();
    const job = (await api.request("GET", `/v1/jobs/${id}`)).json as { job: Job };
    expect(job.job).toMatchObject({ state: "completed", provider: reference.winner?.provider, request: { routing } });
    expect(job.job.routing).toEqual(reference);
    const receipt = (await api.request("GET", `/v1/jobs/${id}/receipt`)).json as { receipt: Receipt };
    expect(receipt.receipt.routing).toEqual(reference);
    expect(new Set(net.requests.map((request) => request.host)).size).toBe(1);
  });

  it.each([
    ["local_only (a placement no candidate meets)", { policy: "cheapest", execution: "local_only" } as RoutingRequest, "placement"],
    ["a maximum cost below every estimate", { policy: "cheapest", maxCostUsd: "0.000001" } as RoutingRequest, "over_max_cost"],
  ])("refuses a request no candidate can serve with NO_ELIGIBLE_PROVIDER and the same candidates on every surface: %s", async (_label, routing, code) => {
    for (const which of ["validate", "estimate"] as const) {
      const answers = await everySurface(which, params, routing);
      const reference = answers["cli 1"].routing;
      if (!reference) throw new Error(`expected a routing decision in the CLI's ${which} refusal`);
      expect(reference.winner).toBeNull();
      expect(reference.candidates.map((candidate) => [candidate.provider, candidate.eligible, candidate.reason.code])).toEqual([
        ...IMAGE_GENERATOR_PROVIDERS.map((provider) => [provider, false, code]),
        ["mock", false, "named_only"],
      ]);
      for (const [surface, answer] of Object.entries(answers)) {
        expect({ ok: answer.ok, code: answer.code }, `${which} ${surface}`).toEqual({ ok: false, code: "NO_ELIGIBLE_PROVIDER" });
        expect(answer.routing, `${which} ${surface}`).toEqual(reference);
      }
    }
    const http = await api.request("POST", "/v1/operations/validate", { body: { operation: "image.generate", params, routing } });
    expect(http.status).toBe(422);
    const job = await api.request("POST", "/v1/jobs", { body: { operation: "image.generate", params, routing } });
    expect(job.status).toBe(422);
    expect((job.json as { error: { code: string } }).error.code).toBe("NO_ELIGIBLE_PROVIDER");
    expect(net.requests).toHaveLength(0);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("refuses a malformed routing member with the same usage error on every surface", async () => {
    const routing = { policy: "cheapest", prefer: ["grok"] } as RoutingRequest;
    const answers = await everySurface("validate", params, routing);
    for (const [surface, answer] of Object.entries(answers)) {
      expect({ ok: answer.ok, code: answer.code }, surface).toEqual({ ok: false, code: "USAGE_ERROR" });
    }
    const http = await api.request("POST", "/v1/jobs", { body: { operation: "image.generate", params, routing } });
    expect(http.status).toBe(400);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });
});

function prefixed(prefix: string, answers: Record<string, Answer>): Record<string, Answer> {
  return Object.fromEntries(Object.entries(answers).map(([surface, answer]) => [`${prefix} ${surface}`, answer]));
}
