/**
 * The job engine for an HTTP caller: a file parameter outside the job
 * workspace and the allowed roots is refused with PATH_NOT_ALLOWED and
 * creates no job, one inside an allowed root runs and is delivered there,
 * a correlation id stays on the job, and approval over HTTP is recorded as
 * such while an agent over MCP is still refused with APPROVAL_NOT_ALLOWED.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openJobStore, type JobStore } from "../jobs/store.js";
import { writePolicy } from "../policy/policy.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork } from "../testing/fake-provider-network.js";
import { createJobEngine, type JobEngine } from "./engine.js";

const SCHEMA = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json"), "utf-8"),
) as Record<string, unknown>;
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(SCHEMA);

let root: string;
let stateDir: string;
let workspace: string;
let allowed: string;
let outside: string;
let store: JobStore | undefined;
let engine: JobEngine | undefined;
let net: FakeProviderNetwork | undefined;
const savedEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-engine-http-"));
  stateDir = join(root, "state");
  workspace = join(root, "workspace");
  allowed = join(root, "allowed");
  outside = join(root, "outside");
  for (const dir of [workspace, allowed, outside]) mkdirSync(dir, { recursive: true });
});

afterEach(async () => {
  engine?.halt();
  engine = undefined;
  store?.close();
  store = undefined;
  net?.uninstall();
  net = undefined;
  process.env = { ...savedEnv };
  rmSync(root, { recursive: true, force: true });
});

function engineWith(allowedRoots: string[] = [allowed]): JobEngine {
  store = openJobStore(stateDir);
  engine = createJobEngine({ store, stateDir, concurrency: 2, pollIntervalMs: 60_000, allowedRoots });
  return engine;
}

const mockParams = (output: string) => ({ provider: "mock", prompt: "a title card", width: 64, height: 36, output });

describe("http path containment", () => {
  it("refuses an absolute path outside the roots, a .. traversal out of a root, and a symlink in a root that resolves outside, creating no job", async () => {
    const e = engineWith();
    symlinkSync(outside, join(allowed, "link"));
    const escapes = [join(outside, "card.png"), join(allowed, "..", "outside", "card.png"), "../outside/card.png", join(allowed, "link", "card.png")];
    for (const output of escapes) {
      const submitted = await e.submit({ operation: "image.generate", params: mockParams(output), cwd: workspace, via: "http" });
      expect(submitted.ok ? "accepted" : submitted.failure.code, output).toBe("PATH_NOT_ALLOWED");
      if (!submitted.ok) expect(submitted.failure.data).toMatchObject({ parameter: "output" });
    }
    await e.tick();
    await e.idle();
    expect(store!.listJobs()).toEqual([]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses an absolute path outside the workspace when the runtime allows no root", async () => {
    const e = engineWith([]);
    const submitted = await e.submit({ operation: "image.generate", params: mockParams(join(allowed, "card.png")), cwd: workspace, via: "http" });
    expect(submitted.ok ? "accepted" : submitted.failure.code).toBe("PATH_NOT_ALLOWED");
    expect(store!.listJobs()).toEqual([]);
  });

  it("runs a job whose output is inside an allowed root, and one whose relative output lands in the workspace", async () => {
    const e = engineWith();
    const inRoot = await e.submit({ operation: "image.generate", params: mockParams(join(allowed, "out", "card.png")), cwd: workspace, via: "http" });
    const inWorkspace = await e.submit({ operation: "image.generate", params: mockParams("card.png"), cwd: workspace, via: "http" });
    if (!inRoot.ok || !inWorkspace.ok) throw new Error("submit refused");
    expect(inRoot.job.request.via).toBe("http");
    await e.tick();
    await e.idle();
    expect(store!.getJob(inRoot.job.id)!.state).toBe("completed");
    expect(store!.getJob(inWorkspace.job.id)!.state).toBe("completed");
    expect(existsSync(join(allowed, "out", "card.png"))).toBe(true);
    expect(existsSync(join(workspace, "card.png"))).toBe(true);
  });
});

describe("http correlation ids", () => {
  it("keeps the correlation id on the job from getJob and listJobs, and a replay returns the job untouched", async () => {
    const e = engineWith();
    const first = await e.submit({ operation: "image.generate", params: mockParams("card.png"), cwd: workspace, via: "http", idempotencyKey: "k-1", correlationId: "order-7" });
    if (!first.ok) throw new Error(first.failure.error);
    expect(first.job.correlationId).toBe("order-7");
    expect(store!.getJob(first.job.id)!.correlationId).toBe("order-7");
    expect(store!.listJobs().map((job) => job.correlationId)).toEqual(["order-7"]);

    const replay = await e.submit({ operation: "image.generate", params: mockParams("card.png"), cwd: workspace, via: "http", idempotencyKey: "k-1", correlationId: "order-8" });
    if (!replay.ok) throw new Error(replay.failure.error);
    expect(replay.replay).toBe(true);
    expect(replay.job.id).toBe(first.job.id);
    expect(replay.job.correlationId).toBe("order-7");
    expect(store!.listJobs()).toHaveLength(1);

    const plain = await e.submit({ operation: "image.generate", params: mockParams("plain.png"), cwd: workspace, via: "cli" });
    if (!plain.ok) throw new Error(plain.failure.error);
    expect(plain.job.correlationId).toBeUndefined();
  });
});

describe("http approval", () => {
  const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5 };

  beforeEach(() => {
    Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
    net = createFakeProviderNetwork();
    net.install();
    const written = writePolicy(stateDir, { maxSpendUsd: "100.00", approvalThresholdUsd: "0.01" });
    if (!written.ok) throw new Error(written.failure.error);
  });

  it("approves over http, recording approvedBy.via http, and delivers the result into the allowed root", async () => {
    const sim = simulateAsyncVideoProvider(net!, { pollsUntilDone: 0 });
    const e = engineWith();
    const output = join(allowed, "boat.mp4");
    const submitted = await e.submit({ operation: "video.generate", params: { ...GROK, output }, cwd: workspace, via: "http" });
    if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);
    expect(submitted.job.state).toBe("waiting_approval");

    const approved = await e.approve(submitted.job.id, "http");
    if (!approved.ok) throw new Error(`${approved.failure.code}: ${approved.failure.error}`);
    expect(approved.job.policy?.approvedBy?.via).toBe("http");
    expect(store!.events(submitted.job.id).find((event) => event.type === "approved")?.data).toMatchObject({ via: "http" });

    await e.idle();
    expect(sim.counts.grok.submits).toBe(1);
    await e.tick();
    await e.idle();
    const done = store!.getJob(submitted.job.id)!;
    expect(done.state).toBe("completed");
    expect(done.receipt?.accounting?.policy).toMatchObject({ approvedBy: { via: "http" } });
    expect(validateReceipt(done.receipt)).toBe(true);
    expect(validateReceipt.errors ?? []).toEqual([]);
    expect(existsSync(output)).toBe(true);
    expect(done.artifacts[0].path).toBe(output);
  });

  it("still refuses an approval from an agent over mcp with APPROVAL_NOT_ALLOWED, leaving the job waiting", async () => {
    const sim = simulateAsyncVideoProvider(net!, { pollsUntilDone: 0 });
    const e = engineWith();
    const submitted = await e.submit({ operation: "video.generate", params: GROK, cwd: workspace, via: "http" });
    if (!submitted.ok) throw new Error(`${submitted.failure.code}: ${submitted.failure.error}`);

    const refused = await e.approve(submitted.job.id, "mcp");
    expect(refused.ok ? "approved" : refused.failure.code).toBe("APPROVAL_NOT_ALLOWED");
    await e.idle();
    expect(store!.getJob(submitted.job.id)!.state).toBe("waiting_approval");
    expect(store!.getJob(submitted.job.id)!.policy?.approvedBy).toBeUndefined();
    expect(sim.counts.grok.submits).toBe(0);
  });
});
