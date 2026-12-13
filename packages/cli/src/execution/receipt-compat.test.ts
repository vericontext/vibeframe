/**
 * Receipt compatibility: the committed receipt fixtures against the
 * committed receipt schema, the example client's version check, and the
 * implementation.
 *
 * The fixtures in `fixtures/receipts/` are real output, never written by
 * hand. `completed.json` and `failed.json` are the receipts of two jobs
 * submitted with caller context to a runtime started here (a mock image,
 * and an OpenAI image on the fake provider network that fails technical
 * validation), read back over `GET /v1/jobs/{id}/receipt`. `pre-m6.json`
 * is a receipt without caller context and runtime identity, the shape of
 * every receipt before M6, as the synchronous execution path still writes
 * it. `m7-routing.json` is the receipt of a routed job (a routing member,
 * no provider named, the three image providers keyed on the fake provider
 * network): the cheapest candidate is rate-limited, so the job falls back
 * to the next one and the receipt carries the whole routing decision with
 * its fallback step. `newer-major.json` is `completed.json` with
 * `schemaVersion` "2". The runtime's temp root is replaced with
 * `/runtime-root` so the files carry no machine path. To regenerate them,
 * run this file with `VIBE_UPDATE_RECEIPT_FIXTURES=1`.
 *
 * `m8-outcome.json` is the receipt of a run under an outcome contract: a
 * mock video clip (made from a mock image with the local FFmpeg) checked
 * against every requirement kind, with the mock semantic evaluator. It
 * carries the outcome section (the contract, the four verdicts, the
 * semantic record, the attempt evidence and the stop reason). It is
 * produced in its own test, which needs FFmpeg, with its temp root
 * replaced by `/runtime-root` too.
 *
 * `pre-m7.json` is frozen, never regenerated: the completed receipt as the
 * implementation wrote it before routing (committed at the end of M6, with
 * no `routing` member), so a receipt a client stored then must keep
 * validating.
 *
 * - Every current fixture, and the frozen pre-routing one, validates with
 *   Ajv 2020 (strict) against the committed schema; the newer major fails
 *   on `schemaVersion` alone.
 * - The example client's `check-receipt` refuses the newer major with both
 *   versions named and accepts the current ones.
 * - A receipt produced now has the same members as the committed fixture
 *   of its kind, so the fixtures cannot drift from the implementation.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, jsonResponse, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import type { Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "fixtures", "receipts");
const SCHEMA = resolve(here, "..", "..", "schemas", "execution", "receipt.schema.json");
const CLIENT = resolve(here, "..", "..", "..", "..", "examples", "eikonexus-integration", "client.mjs");
const UPDATE = process.env.VIBE_UPDATE_RECEIPT_FIXTURES === "1";

/** Fixtures this file regenerates, by the kind of receipt they hold. */
const PRODUCED = ["completed", "failed", "pre-m6", "m7-routing"] as const;
type Produced = (typeof PRODUCED)[number];
/** Receipts written before routing, kept as they were committed. */
const FROZEN = ["pre-m7.json"] as const;
/** The receipt of a run under an outcome contract, produced in its own test (it needs FFmpeg). */
const OUTCOME_FIXTURE = "m8-outcome.json";
const CURRENT = [...PRODUCED.map((kind) => `${kind}.json`), OUTCOME_FIXTURE, ...FROZEN];
const NEWER_MAJOR = "newer-major.json";
const ROOT_PLACEHOLDER = "/runtime-root";

const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(readFileSync(SCHEMA, "utf-8")) as Record<string, unknown>);

const CALLERS = {
  completed: { application: "eikonexus-integration-example", correlationId: "corr-fixture-completed", externalProjectRef: "example-project/storyboard-1" },
  failed: { application: "eikonexus-integration-example", correlationId: "corr-fixture-failed", externalProjectRef: "example-project/storyboard-2" },
  routed: { application: "eikonexus-integration-example", correlationId: "corr-fixture-m7-routing", externalProjectRef: "example-project/storyboard-3" },
};

/** The image providers' hosts and image routes on the fake provider network, to rate-limit the routed job's first choice. */
const IMAGE_ROUTES: Record<string, { host: string; path: RegExp }> = {
  openai: { host: "api.openai.com", path: /^\/v1\/images\/(generations|edits)$/ },
  gemini: { host: "generativelanguage.googleapis.com", path: /^\/v1beta\/models\/[^/]+:generateContent$/ },
  grok: { host: "api.x.ai", path: /^\/v1\/images\/(generations|edits)$/ },
};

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

const fixture = (name: string): Receipt => JSON.parse(readFileSync(join(FIXTURES, name), "utf-8")) as Receipt;

/** Every member path of a value (`.a.b`, `.list[].c`), sorted and unique. */
function membersOf(value: unknown, prefix = ""): string[] {
  const paths = new Set<string>();
  const walk = (node: unknown, at: string) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, `${at}[]`);
    } else if (node && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        paths.add(`${at}.${key}`);
        walk(child, `${at}.${key}`);
      }
    }
  };
  walk(value, prefix);
  return [...paths].sort();
}

/**
 * Run the runtime and return a completed and a failed job receipt (with
 * caller context), a receipt without the M6 members, and the receipt of a
 * routed job that fell back once.
 */
async function produceReceipts(): Promise<Record<Produced, Receipt>> {
  Object.assign(process.env, {
    OPENAI_API_KEY: "test-openai-receipt-compat",
    GOOGLE_API_KEY: "test-google-receipt-compat",
    XAI_API_KEY: "test-xai-receipt-compat",
    VIBE_TAKES: "off",
  });
  net = createFakeProviderNetwork();
  net.install();
  api = await startApiRuntime({ prefix: "vibe-receipt-compat-" });

  const submit = async (body: Record<string, unknown>) => {
    const response = await api!.request("POST", "/v1/jobs", { body });
    if (response.status !== 201) throw new Error(`submit ${response.status}: ${response.text}`);
    return (response.json as { job: { id: string } }).job.id;
  };
  const completedId = await submit({
    operation: "image.generate",
    params: { provider: "mock", prompt: "a title card", width: 48, height: 24, output: "card.png" },
    caller: CALLERS.completed,
  });
  // The fake provider answers with a 1x1 image, so a 1024x1024 request fails technical validation.
  const failedId = await submit({
    operation: "image.generate",
    params: { provider: "openai", prompt: "a kite", size: "1024x1024", output: "kite.png" },
    caller: CALLERS.failed,
  });
  // The routed job: cheapest, no provider named. Its first choice is rate-limited, so it falls back to the next candidate.
  const routed = { operation: "image.generate", params: { prompt: "a lighthouse", output: "lighthouse.png" }, routing: { policy: "cheapest" } };
  const decided = await api.request("POST", "/v1/operations/validate", { body: routed });
  const first = (decided.json as { validated?: { provider: string } } | undefined)?.validated?.provider;
  if (decided.status !== 200 || first === undefined || !IMAGE_ROUTES[first]) throw new Error(`validate ${decided.status}: ${decided.text}`);
  net.on("POST", IMAGE_ROUTES[first].host, IMAGE_ROUTES[first].path, () => jsonResponse({ error: "Rate limit exceeded: too many requests." }, 429, { "retry-after": "0" }));
  const routedId = await submit({ ...routed, caller: CALLERS.routed });
  await api.runtime.engine.idle();
  const receiptOf = async (id: string) => {
    const response = await api!.request("GET", `/v1/jobs/${id}/receipt`);
    if (response.status !== 200) throw new Error(`receipt ${response.status}: ${response.text}`);
    return (response.json as { receipt: Receipt }).receipt;
  };

  const work = join(api.root, "work");
  mkdirSync(work);
  const sync = await executeOperation(
    { operation: "image.generate", params: { provider: "mock", prompt: "a title card", width: 48, height: 24, output: "card.png" } },
    { cwd: work, via: "cli", stateDir: api.stateDir },
  );
  if (!sync.ok) throw new Error(`${sync.failure.code}: ${sync.failure.error}`);

  const normalize = (receipt: Receipt) => JSON.parse(JSON.stringify(receipt).split(api!.root).join(ROOT_PLACEHOLDER)) as Receipt;
  return {
    completed: normalize(await receiptOf(completedId)),
    failed: normalize(await receiptOf(failedId)),
    "pre-m6": normalize(sync.receipt),
    "m7-routing": normalize(await receiptOf(routedId)),
  };
}

/**
 * The receipt of a mock video clip under an outcome contract that states
 * every requirement kind and selects the mock semantic evaluator.
 */
async function produceOutcomeReceipt(): Promise<Receipt> {
  const root = mkdtempSync(join(tmpdir(), "vibe-receipt-compat-m8-"));
  try {
    const cwd = join(root, "work");
    mkdirSync(cwd);
    const ctx = { cwd, via: "cli" as const, stateDir: join(root, "state") };
    const frame = await executeOperation({ operation: "image.generate", params: { provider: "mock", prompt: "a paper boat", width: 64, height: 36, output: "frame.png" } }, ctx);
    if (!frame.ok) throw new Error(`${frame.failure.code}: ${frame.failure.error}`);
    const clip = await executeOperation(
      {
        operation: "video.generate",
        params: { provider: "mock", prompt: "a paper boat drifts", image: "frame.png", output: "boat.mp4", duration: 2 },
        outcome: {
          requirements: { format: "video/mp4", resolution: { width: 64, height: 36 }, aspectRatio: "16:9", durationSeconds: { min: 1, max: 3 }, audio: "absent", artifactCount: 1 },
          attempts: { max: 1 },
          maxSpendUsd: "0.00",
          semantic: { evaluator: "mock" },
        },
      },
      ctx,
    );
    if (!clip.ok) throw new Error(`${clip.failure.code}: ${clip.failure.error}`);
    const text = JSON.stringify(clip.receipt).split(realpathSync(root)).join(ROOT_PLACEHOLDER).split(root).join(ROOT_PLACEHOLDER);
    return JSON.parse(text) as Receipt;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFixtures(produced: Record<Produced, Receipt>): void {
  mkdirSync(FIXTURES, { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(join(FIXTURES, name), `${JSON.stringify(value, null, 2)}\n`);
  for (const [kind, receipt] of Object.entries(produced)) write(`${kind}.json`, receipt);
  write(NEWER_MAJOR, { ...produced.completed, schemaVersion: "2" });
}

function checkReceipt(file: string) {
  return spawnSync(process.execPath, [CLIENT, "check-receipt", file], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 });
}

describe("receipt fixtures", () => {
  it("a receipt produced now has the members of the committed fixture of its kind", async () => {
    const produced = await produceReceipts();
    if (UPDATE) writeFixtures(produced);
    expect(produced.completed.caller).toEqual(CALLERS.completed);
    expect(produced.failed.caller).toEqual(CALLERS.failed);
    expect(produced["m7-routing"].caller).toEqual(CALLERS.routed);
    expect(produced["m7-routing"].routing?.fallback).toEqual([expect.objectContaining({ attempt: 1, kind: "rate-limit", outcome: "taken" })]);
    for (const kind of PRODUCED) {
      expect(membersOf(produced[kind]), kind).toEqual(membersOf(fixture(`${kind}.json`)));
    }
  }, 60_000);

  it.skipIf(!ffmpegToolsAvailable())("an outcome receipt produced now has the members of the committed m8 fixture", async () => {
    const produced = await produceOutcomeReceipt();
    if (UPDATE) writeFileSync(join(FIXTURES, OUTCOME_FIXTURE), `${JSON.stringify(produced, null, 2)}\n`);
    expect(produced.status).toBe("completed");
    expect(membersOf(produced)).toEqual(membersOf(fixture(OUTCOME_FIXTURE)));
  }, 60_000);

  it("the m8 fixture carries the outcome section: the contract, four verdicts, a probabilistic semantic record, the attempt evidence and the stop reason", () => {
    const m8 = fixture(OUTCOME_FIXTURE);
    expect(m8.status).toBe("completed");
    const outcome = m8.outcome;
    if (!outcome) throw new Error("m8-outcome.json has no outcome section");
    expect(Object.keys(outcome.verdicts)).toEqual(["execution", "integrity", "technical", "compliance"]);
    for (const verdict of Object.values(outcome.verdicts)) expect(verdict.status).toBe("passed");
    expect(outcome.semantic).toMatchObject({ status: "passed", evaluator: { id: "mock" }, probabilistic: true });
    expect(m8.validation.semantic.status).toBe("performed");
    expect(outcome.attempts).toHaveLength(1);
    expect(outcome).toMatchObject({ submissions: 1, stopReason: "outcome_met" });
    expect(JSON.stringify(m8)).not.toMatch(/\/(private|var|tmp)\//);
    // Every earlier fixture has no outcome section and says semantic evaluation was not performed.
    for (const name of CURRENT.filter((file) => file !== OUTCOME_FIXTURE)) {
      expect("outcome" in fixture(name), name).toBe(false);
      expect(fixture(name).validation.semantic.status, name).toBe("not-performed");
    }
  });

  it("are all committed: a completed and a failed receipt with caller and runtime, one without them, a routed one, one from before routing, and a newer major", () => {
    expect(readdirSync(FIXTURES).sort()).toEqual([...CURRENT, NEWER_MAJOR].sort());
    const completed = fixture("completed.json");
    const failed = fixture("failed.json");
    const preM6 = fixture("pre-m6.json");
    const routed = fixture("m7-routing.json");
    const preM7 = fixture("pre-m7.json");
    expect(completed.status).toBe("completed");
    expect(failed.status).toBe("failed");
    for (const receipt of [completed, failed, routed]) {
      expect(receipt.caller?.correlationId).toMatch(/^corr-fixture-/);
      expect(receipt.runtime?.id).toMatch(/^rt_[0-9a-f]{32}$/);
      expect(receipt.jobId).toMatch(/^job_/);
    }
    expect(completed.runtime).toEqual(failed.runtime);
    expect(routed.runtime).toEqual(completed.runtime);
    expect("caller" in preM6).toBe(false);
    expect("runtime" in preM6).toBe(false);

    // The routed receipt: a constraint-only request, every candidate with its reason, and one fallback step.
    expect(routed.status).toBe("completed");
    const routing = routed.routing;
    if (!routing) throw new Error("m7-routing.json has no routing decision");
    expect(routing).toMatchObject({ version: "1", operation: "image.generate", policy: "cheapest", requested: { provider: null, model: null } });
    expect(routing.winner?.provider).toBe(routed.provider);
    expect(routing.fallback).toEqual([expect.objectContaining({ attempt: 1, to: routed.provider, kind: "rate-limit", outcome: "taken" })]);
    const tried = routing.fallback?.[0].from;
    expect(routing.candidates.find((candidate) => candidate.provider === tried)?.reason.code).toBe("failed_attempt");
    expect(routing.candidates.every((candidate) => typeof candidate.reason.code === "string" && typeof candidate.eligible === "boolean")).toBe(true);

    // The receipt from before routing has none of it, and keeps the M6 members.
    expect("routing" in preM7).toBe(false);
    expect(preM7.caller?.correlationId).toBe(CALLERS.completed.correlationId);
    expect(preM7.runtime?.id).toMatch(/^rt_[0-9a-f]{32}$/);
  });

  it("the current fixtures validate against the committed receipt schema (Ajv 2020, strict)", () => {
    for (const name of CURRENT) {
      const valid = validateReceipt(fixture(name));
      expect(validateReceipt.errors ?? [], name).toEqual([]);
      expect(valid, name).toBe(true);
    }
  });

  it("the newer-major fixture fails validation on schemaVersion alone", () => {
    const newer = fixture(NEWER_MAJOR);
    expect(newer.schemaVersion).toBe("2");
    expect({ ...newer, schemaVersion: "1" }).toEqual(fixture("completed.json"));
    expect(validateReceipt(newer)).toBe(false);
    const errors = validateReceipt.errors ?? [];
    expect(errors.length).toBeGreaterThan(0);
    for (const error of errors) expect(error.instancePath).toBe("/schemaVersion");
  });

  it("the example client's check-receipt refuses the newer major naming both versions, and accepts the current ones", () => {
    const refused = checkReceipt(join(FIXTURES, NEWER_MAJOR));
    expect(refused.status).not.toBe(0);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toMatch(/^RECEIPT_VERSION_UNSUPPORTED: /);
    expect(refused.stderr).toContain('schemaVersion "2"');
    expect(refused.stderr).toContain('schemaVersion "1"');

    for (const name of CURRENT) {
      const accepted = checkReceipt(join(FIXTURES, name));
      expect(accepted.status, `${name}: ${accepted.stderr}`).toBe(0);
      expect(accepted.stdout).toContain("schemaVersion 1");
    }
  });
});
