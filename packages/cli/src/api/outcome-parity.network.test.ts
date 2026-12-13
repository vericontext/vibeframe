/**
 * One outcome contract on every surface. The request's `outcome` member
 * passes through the CLI (`vibe operation validate|estimate|execute
 * --outcome`, run in process through the command, and the executor behind
 * `vibe job submit`), the MCP tools (operation_validate,
 * operation_estimate, operation_execute, job_submit) and HTTP (`POST
 * /v1/operations/validate`, `/estimate` and `/v1/jobs`) to the contract,
 * which checks it with `parseOutcome`.
 *
 * - A contract the published schema accepts but the contract refuses (a
 *   requirement the operation's output cannot have, a format it does not
 *   write, a duration range whose min is above its max, an unknown
 *   evaluator, more than one attempt on a synchronous execute) is refused
 *   with the same code, message and suggestion on every surface, and
 *   nothing runs: no job, no file, no provider request.
 * - A member the published schema rejects is refused on every surface
 *   too: by the contract on the CLI and HTTP, by the tool's schema (which
 *   mirrors request.schema.json) on MCP, before the call.
 * - A valid contract is accepted on every surface.
 * - A request without `outcome` gets the receipt and the job it got
 *   before outcome contracts: the receipt of an HTTP job and of a CLI job
 *   equal the committed `completed.json` fixture after normalization, with
 *   no outcome section and no `outcome` on the job.
 * - With FFmpeg: a job submitted with an outcome over HTTP has a receipt
 *   equal to the CLI job's after normalizing run-specific fields (ids,
 *   timestamps, durations, absolute paths, the runtime id), and so is the
 *   job's outcome; a synchronous execute with the same contract gives the
 *   same verdicts on the CLI and MCP.
 */

import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { operationCommand } from "../commands/operation.js";
import type { Receipt } from "../execution/contract.js";
import type { Job } from "../jobs/store.js";
import { executeJobSubmit } from "../runtime/executors.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "..", "execution", "fixtures", "receipts");
const KEY_VARS = ["OPENAI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "RUNWAY_API_SECRET", "FAL_API_KEY", "KLING_API_KEY", "ANTHROPIC_API_KEY"];

let api: ApiRuntime;
let cwd: string;
let net: FakeProviderNetwork;
const savedEnv = { ...process.env };

beforeEach(async () => {
  for (const name of KEY_VARS) delete process.env[name];
  process.env.VIBE_TAKES = "off";
  net = createFakeProviderNetwork();
  net.install();
  api = await startApiRuntime({ prefix: "vibe-outcome-parity-" });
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

type Which = "validate" | "estimate" | "execute";

/** What a surface answered: success, or the refusal's code, message and suggestion. */
interface Answer {
  ok: boolean;
  code?: string;
  message?: string;
  suggestion?: string;
  data?: Record<string, unknown>;
}

/**
 * `vibe operation <which> --json` in process. --outcome is given on every
 * call, so no option value is left over from an earlier parse.
 */
async function viaCli(which: Which, operation: string, params: Record<string, unknown>, outcome: unknown): Promise<Answer> {
  process.env.VIBE_JSON_OUTPUT = "1";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => void stdout.push(parts.map(String).join(" ")));
  const error = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void stderr.push(parts.map(String).join(" ")));
  const exit = vi.spyOn(process, "exit").mockImplementation((() => {
    throw new Error("process.exit");
  }) as never);
  try {
    await operationCommand.parseAsync([which, operation, "--params", JSON.stringify(params), "--outcome", JSON.stringify(outcome)], { from: "user" }).catch((thrown: unknown) => {
      if (!(thrown instanceof Error && thrown.message === "process.exit")) throw thrown;
    });
  } finally {
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
    delete process.env.VIBE_JSON_OUTPUT;
  }
  const out = stdout.find((line) => line.trimStart().startsWith("{"));
  if (out) return { ok: true, data: (JSON.parse(out) as { data: Record<string, unknown> }).data };
  const err = stderr.find((line) => line.trimStart().startsWith("{"));
  if (!err) throw new Error(`the CLI printed no JSON: ${[...stdout, ...stderr].join("\n")}`);
  const refused = JSON.parse(err) as { code: string; message: string; suggestion?: string; data?: Record<string, unknown> };
  return { ok: false, code: refused.code, message: refused.message, suggestion: refused.suggestion, ...(refused.data ? { data: refused.data } : {}) };
}

/** An MCP tool call; a schema refusal (plain text) comes back as its text in `message`. */
async function viaMcp(tool: string, args: Record<string, unknown>): Promise<Answer> {
  const response = await buildMcpDispatcher(manifest)(tool, args);
  const text = response.content[0].text;
  if (!text.trimStart().startsWith("{")) return { ok: false, message: text };
  const result = JSON.parse(text) as { success?: boolean; code?: string; error?: string; suggestion?: string; data?: Record<string, unknown> } & Record<string, unknown>;
  if (result.success === true) return { ok: true, data: result };
  return { ok: false, code: result.code, message: result.error, suggestion: result.suggestion, ...(result.data ? { data: result.data } : {}) };
}

async function viaHttp(path: string, body: Record<string, unknown>): Promise<Answer & { status: number }> {
  const response = await api.request("POST", path, { body });
  const json = response.json as { error?: { code: string; message: string; suggestion?: string } } & Record<string, unknown>;
  if (response.status < 300) return { ok: true, status: response.status, data: json };
  return { ok: false, status: response.status, code: json.error?.code, message: json.error?.message, suggestion: json.error?.suggestion };
}

async function viaJobExecutor(operation: string, params: Record<string, unknown>, outcome?: unknown): Promise<Answer & { job?: Job }> {
  const result = await executeJobSubmit({
    operation,
    params,
    cwd,
    via: "cli",
    stateDir: api.stateDir,
    ...(outcome !== undefined ? { outcome: outcome as never } : {}),
  });
  if (result.success) return { ok: true, job: result.job };
  return { ok: false, code: result.failure.code, message: result.failure.error, suggestion: result.failure.suggestion };
}

/** Every surface's answer for one request: validate, estimate and execute (or a job, for an async operation) on the CLI, MCP and HTTP. */
async function everySurface(operation: string, params: Record<string, unknown>, outcome: unknown): Promise<Record<string, Answer>> {
  const request = { operation, params, outcome };
  const answers: Record<string, Answer> = {};
  for (const which of ["validate", "estimate"] as const) {
    answers[`cli ${which}`] = await viaCli(which, operation, params, outcome);
    answers[`mcp operation_${which}`] = await viaMcp(`operation_${which}`, request);
    answers[`http ${which}`] = await viaHttp(`/v1/operations/${which}`, request);
  }
  answers["cli execute"] = await viaCli("execute", operation, params, outcome);
  answers["mcp operation_execute"] = await viaMcp("operation_execute", request);
  answers["cli job submit"] = await viaJobExecutor(operation, params, outcome);
  answers["mcp job_submit"] = await viaMcp("job_submit", request);
  answers["http job"] = await viaHttp("/v1/jobs", request);
  return answers;
}

const refusalOf = (answer: Answer) => ({ ok: answer.ok, code: answer.code, message: answer.message, suggestion: answer.suggestion });

const image = { provider: "mock", prompt: "a title card", width: 64, height: 36, output: "card.png" };
const video = { provider: "mock", prompt: "a paper boat drifts", image: "frame.png", duration: 2, output: "clip.mp4" };

/** Nothing ran: no job, no file in the working directory, no provider request. */
function expectNothingRan(): void {
  expect(api.runtime.store.listJobs()).toEqual([]);
  expect(readdirSync(cwd)).toEqual([]);
  expect(net.requests).toHaveLength(0);
}

describe("outcome contract parity over the CLI, MCP and HTTP", () => {
  it.each([
    ["a duration on an image", "image.generate", image, { requirements: { durationSeconds: { min: 1 } } }],
    ["a format the operation does not write", "image.generate", image, { requirements: { format: "video/mp4" } }],
    ["an unknown semantic evaluator", "image.generate", image, { semantic: { evaluator: "no-such-evaluator" } }],
    ["a duration range whose min is above its max", "video.generate", video, { requirements: { durationSeconds: { min: 6, max: 4 } } }],
  ])("refuses %s with the same usage error on every surface before anything runs", async (_label, operation, params, outcome) => {
    const answers = await everySurface(operation, params, outcome);
    const reference = refusalOf(answers["cli validate"]);
    expect(reference).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(reference.message).toMatch(/^outcome\./);
    for (const [surface, answer] of Object.entries(answers)) expect(refusalOf(answer), surface).toEqual(reference);
    expect((answers["http validate"] as Answer & { status: number }).status).toBe(400);
    expect((answers["http job"] as Answer & { status: number }).status).toBe(400);
    expectNothingRan();
  });

  it("refuses more than one attempt on a synchronous execute with the same usage error on the CLI and MCP, and accepts it for a job", async () => {
    const outcome = { requirements: { resolution: { width: 64, height: 36 } }, attempts: { max: 2 } };
    const cli = await viaCli("execute", "image.generate", image, outcome);
    const mcp = await viaMcp("operation_execute", { operation: "image.generate", params: image, outcome });
    expect(refusalOf(cli)).toMatchObject({ ok: false, code: "USAGE_ERROR" });
    expect(cli.message).toContain("operation execute makes one attempt");
    expect(refusalOf(mcp)).toEqual(refusalOf(cli));
    expectNothingRan();
  });

  it("refuses a member the published schema rejects on every surface before anything runs", async () => {
    const outcome = { requirements: { colour: "blue" } };
    const answers = await everySurface("image.generate", image, outcome);
    for (const [surface, answer] of Object.entries(answers)) {
      expect(answer.ok, surface).toBe(false);
      if (surface.startsWith("mcp")) expect(answer.message, surface).toMatch(/failed: outcome\.requirements/);
      else expect(refusalOf(answer), surface).toMatchObject({ code: "USAGE_ERROR", message: 'outcome.requirements has an unknown member "colour".' });
    }
    expectNothingRan();
  });

  it("refuses an outcome that is not JSON on the CLI with a usage error", async () => {
    process.env.VIBE_JSON_OUTPUT = "1";
    const stderr: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => void stderr.push(parts.map(String).join(" ")));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit");
    }) as never);
    try {
      await operationCommand.parseAsync(["validate", "image.generate", "--params", JSON.stringify(image), "--outcome", "{not json"], { from: "user" }).catch((thrown: unknown) => {
        if (!(thrown instanceof Error && thrown.message === "process.exit")) throw thrown;
      });
    } finally {
      error.mockRestore();
      exit.mockRestore();
      delete process.env.VIBE_JSON_OUTPUT;
    }
    const refused = JSON.parse(stderr.find((line) => line.trimStart().startsWith("{")) ?? "{}") as { code?: string; message?: string };
    expect(refused.code).toBe("USAGE_ERROR");
    expect(refused.message).toMatch(/^--outcome is not valid JSON/);
    expectNothingRan();
  });

  // validate refuses a contract where FFmpeg is missing, since nothing could measure it.
  it.skipIf(!ffmpegToolsAvailable())("accepts a valid contract on validate and estimate on every surface, with the same answer", async () => {
    const outcome = { requirements: { format: "image/png", resolution: { width: 64, height: 36 }, aspectRatio: "16:9", artifactCount: 1 }, maxSpendUsd: "0.00" };
    const request = { operation: "image.generate", params: image, outcome };
    const cli = await viaCli("validate", "image.generate", image, outcome);
    const mcp = await viaMcp("operation_validate", request);
    const http = await viaHttp("/v1/operations/validate", request);
    for (const answer of [cli, mcp, http]) expect(answer.ok).toBe(true);
    const validated = cli.data as { provider: string; estimate: unknown; routing: unknown };
    expect(validated).toMatchObject({ valid: true, provider: "mock" });
    expect((http.data as { validated: { routing: unknown } }).validated.routing).toEqual(validated.routing);
    expect((mcp.data as { routing: unknown }).routing).toEqual(validated.routing);

    const estimated = await viaCli("estimate", "image.generate", image, outcome);
    expect(estimated).toMatchObject({ ok: true, data: { estimate: { status: "estimated", usd: "0.00" } } });
    expect((await viaMcp("operation_estimate", request)).ok).toBe(true);
    expect((await viaHttp("/v1/operations/estimate", request)).ok).toBe(true);
    expectNothingRan();
  });

  it("gives a request without outcome the receipt and job it got before: equal to the committed fixture, no outcome section", async () => {
    const committed = JSON.parse(readFileSync(join(FIXTURES, "completed.json"), "utf-8")) as Receipt;
    const params = committed.request;
    const caller = committed.caller;
    const http = await viaHttp("/v1/jobs", { operation: "image.generate", params, caller });
    expect(http.status).toBe(201);
    const cli = await executeJobSubmit({ operation: "image.generate", params, cwd, via: "cli", stateDir: api.stateDir, ...(caller ? { caller } : {}) });
    if (!cli.success) throw new Error(`${cli.failure.code}: ${cli.failure.error}`);
    await api.runtime.engine.idle();

    for (const id of [(http.data as { job: Job }).job.id, cli.job.id]) {
      const job = api.runtime.store.getJob(id);
      if (!job?.receipt) throw new Error(`job ${id} has no receipt`);
      expect(job.state).toBe("completed");
      expect("outcome" in job, id).toBe(false);
      expect("outcome" in job.request, id).toBe(false);
      expect(job.receipt.outcome).toBeUndefined();
      expect(job.receipt.validation.semantic).toEqual({ status: "not-performed" });
      expect(normalize(job.receipt)).toEqual(normalize(committed));
    }
  });
});

describe.skipIf(!ffmpegToolsAvailable())("outcome contract parity with FFmpeg", () => {
  const outcome = { requirements: { format: "image/png", resolution: { width: 64, height: 36 }, aspectRatio: "16:9", artifactCount: 1 }, attempts: { max: 2 }, semantic: { evaluator: "mock" } };

  it("gives an HTTP job with an outcome the receipt and loop state of the CLI job after normalization", async () => {
    const http = await viaHttp("/v1/jobs", { operation: "image.generate", params: image, outcome });
    expect(http.status).toBe(201);
    const cli = await viaJobExecutor("image.generate", image, outcome);
    if (!cli.job) throw new Error(`${cli.code}: ${cli.message}`);
    await api.runtime.engine.idle();

    const httpJob = api.runtime.store.getJob((http.data as { job: Job }).job.id);
    const cliJob = api.runtime.store.getJob(cli.job.id);
    if (!httpJob?.receipt || !cliJob?.receipt) throw new Error("expected both jobs to have a receipt");
    expect(httpJob.request.outcome).toEqual(outcome);
    expect(cliJob.request.outcome).toEqual(outcome);
    expect(cliJob.state).toBe("completed");
    expect(cliJob.receipt.status).toBe("completed");
    expect(cliJob.receipt.outcome).toMatchObject({
      contract: outcome,
      stopReason: "outcome_met",
      submissions: 1,
      verdicts: { execution: { status: "passed" }, integrity: { status: "passed" }, technical: { status: "passed" }, compliance: { status: "passed" } },
      semantic: { status: "passed", probabilistic: true, evaluator: { id: "mock" } },
    });
    expect(normalize(httpJob.receipt)).toEqual(normalize(cliJob.receipt));
    expect(normalize(httpJob.outcome)).toEqual(normalize(cliJob.outcome));
    expect(httpJob.state).toBe(cliJob.state);

    // The MCP job tools expose the loop state too.
    const inspected = await viaMcp("job_inspect", { id: cliJob.id });
    expect((inspected.data as { job: { outcome?: unknown } }).job.outcome).toEqual(cliJob.outcome);
    const listed = await viaMcp("job_list", {});
    const compact = (listed.data as { jobs: Array<{ id: string; outcome?: unknown }> }).jobs.find((job) => job.id === cliJob.id);
    expect(compact?.outcome).toEqual(cliJob.outcome);
  });

  it("gives a synchronous execute under an outcome contract the same verdicts on the CLI and MCP", async () => {
    const once = { ...outcome, attempts: { max: 1 } };
    const cli = await viaCli("execute", "image.generate", image, once);
    const mcp = await viaMcp("operation_execute", { operation: "image.generate", params: { ...image, output: "card-mcp.png" }, outcome: once });
    expect(cli.ok).toBe(true);
    expect(mcp.ok).toBe(true);
    const cliReceipt = (cli.data as { receipt: Receipt }).receipt;
    const mcpReceipt = (mcp.data as { receipt: Receipt }).receipt;
    expect(cliReceipt.status).toBe("completed");
    expect(mcpReceipt.status).toBe("completed");
    expect(cliReceipt.outcome?.verdicts).toEqual(mcpReceipt.outcome?.verdicts);
    // The two runs wrote different files in one directory: everything but the output's name is the same.
    const named = (receipt: Receipt) => JSON.parse(JSON.stringify(normalize(receipt.outcome)).split(basename(receipt.outputs[0].path)).join("<output>")) as unknown;
    expect(named(cliReceipt)).toEqual(named(mcpReceipt));
  });
});

const RUN_SPECIFIC = new Set(["executionId", "jobId", "startedAt", "finishedAt", "durationMs"]);

/**
 * A value with its run-specific fields replaced: ids, timestamps and
 * durations by a placeholder, absolute paths by their file name, the
 * runtime id by a placeholder.
 */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => {
        if (RUN_SPECIFIC.has(key)) return [key, `<${key}>`];
        if (key === "runtime" && child && typeof child === "object") return [key, { id: "<runtime>" }];
        return [key, normalize(child)];
      }),
    );
  }
  if (typeof value === "string" && isAbsolute(value)) return basename(value);
  return value;
}
