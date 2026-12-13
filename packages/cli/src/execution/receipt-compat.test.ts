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
 * it. `newer-major.json` is `completed.json` with `schemaVersion` "2".
 * The runtime's temp root is replaced with `/runtime-root` so the files
 * carry no machine path. To regenerate them, run this file with
 * `VIBE_UPDATE_RECEIPT_FIXTURES=1`.
 *
 * - Every current fixture validates with Ajv 2020 (strict) against the
 *   committed schema; the newer major fails on `schemaVersion` alone.
 * - The example client's `check-receipt` refuses the newer major with both
 *   versions named and accepts the current ones.
 * - A receipt produced now has the same members as the committed fixture
 *   of its kind, so the fixtures cannot drift from the implementation.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";

import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import type { Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "fixtures", "receipts");
const SCHEMA = resolve(here, "..", "..", "schemas", "execution", "receipt.schema.json");
const CLIENT = resolve(here, "..", "..", "..", "..", "examples", "eikonexus-integration", "client.mjs");
const UPDATE = process.env.VIBE_UPDATE_RECEIPT_FIXTURES === "1";

const CURRENT = ["completed.json", "failed.json", "pre-m6.json"] as const;
const NEWER_MAJOR = "newer-major.json";
const ROOT_PLACEHOLDER = "/runtime-root";

const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(readFileSync(SCHEMA, "utf-8")) as Record<string, unknown>);

const CALLERS = {
  completed: { application: "eikonexus-integration-example", correlationId: "corr-fixture-completed", externalProjectRef: "example-project/storyboard-1" },
  failed: { application: "eikonexus-integration-example", correlationId: "corr-fixture-failed", externalProjectRef: "example-project/storyboard-2" },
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

/** Run the runtime and return a completed and a failed job receipt (with caller context) and a receipt without the M6 members. */
async function produceReceipts(): Promise<Record<"completed" | "failed" | "pre-m6", Receipt>> {
  Object.assign(process.env, { OPENAI_API_KEY: "test-openai-receipt-compat", VIBE_TAKES: "off" });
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
  return { completed: normalize(await receiptOf(completedId)), failed: normalize(await receiptOf(failedId)), "pre-m6": normalize(sync.receipt) };
}

function writeFixtures(produced: Record<"completed" | "failed" | "pre-m6", Receipt>): void {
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
    for (const kind of ["completed", "failed", "pre-m6"] as const) {
      expect(membersOf(produced[kind]), kind).toEqual(membersOf(fixture(`${kind}.json`)));
    }
  }, 60_000);

  it("are all committed: a completed and a failed receipt with caller and runtime, one without them, and a newer major", () => {
    expect(readdirSync(FIXTURES).sort()).toEqual([...CURRENT, NEWER_MAJOR].sort());
    const completed = fixture("completed.json");
    const failed = fixture("failed.json");
    const preM6 = fixture("pre-m6.json");
    expect(completed.status).toBe("completed");
    expect(failed.status).toBe("failed");
    for (const receipt of [completed, failed]) {
      expect(receipt.caller?.correlationId).toMatch(/^corr-fixture-/);
      expect(receipt.runtime?.id).toMatch(/^rt_[0-9a-f]{32}$/);
      expect(receipt.jobId).toMatch(/^job_/);
    }
    expect(completed.runtime).toEqual(failed.runtime);
    expect("caller" in preM6).toBe(false);
    expect("runtime" in preM6).toBe(false);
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
