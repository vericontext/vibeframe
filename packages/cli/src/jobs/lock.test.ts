/**
 * The single-writer lock: a live holder refuses a second acquire, while a
 * dead pid, a reused pid that does not echo the nonce, or an unparsable lock
 * is taken over.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RuntimeAlreadyRunningError,
  acquireRuntimeLock,
  readRuntimeLock,
  runtimeLiveness,
  type LockProbe,
  type RuntimeLockHolder,
} from "./lock.js";
import { lockPath } from "./paths.js";

let stateDir: string;

beforeEach(() => {
  stateDir = join(mkdtempSync(join(tmpdir(), "vibe-lock-")), "state");
});

afterEach(() => {
  rmSync(dirname(stateDir), { recursive: true, force: true });
});

/** Stands in for the transport ping: a live holder echoes its nonce. */
const echoing: LockProbe = async (holder) => holder.nonce;
const silent: LockProbe = async () => null;
const fast = { startingWindowMs: 50, retryIntervalMs: 5 };

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (!child.pid) throw new Error("could not spawn a child process");
  return child.pid;
}

function writeLock(holder: RuntimeLockHolder | string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(lockPath(stateDir), typeof holder === "string" ? holder : JSON.stringify(holder), { mode: 0o600 });
}

const lockFiles = () => readdirSync(stateDir).filter((name) => name.startsWith("runtime.lock"));

describe("acquireRuntimeLock", () => {
  it("creates an owner-only lock holding pid, nonce and start time", async () => {
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    expect(statSync(lockPath(stateDir)).mode & 0o777).toBe(0o600);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(await readRuntimeLock(stateDir)).toEqual({ pid: process.pid, nonce: lock.nonce, startedAt: lock.startedAt });
  });

  it("refuses a second acquire while the holder answers its nonce, and leaves the lock intact", async () => {
    const first = await acquireRuntimeLock(stateDir, { probe: echoing });
    await first.publishEndpoint({ port: 4242, token: "secret" });
    const before = readFileSync(lockPath(stateDir), "utf-8");

    const second = acquireRuntimeLock(stateDir, { probe: echoing, ...fast });
    await expect(second).rejects.toBeInstanceOf(RuntimeAlreadyRunningError);
    await expect(second).rejects.toMatchObject({ code: "RUNTIME_ALREADY_RUNNING", pid: process.pid, stateDir });

    expect(readFileSync(lockPath(stateDir), "utf-8")).toBe(before);
    expect(lockFiles()).toEqual(["runtime.lock"]);
  });

  it("takes over a lock whose pid is dead", async () => {
    writeLock({ pid: deadPid(), nonce: "old", startedAt: "2026-01-01T00:00:00.000Z", port: 1, token: "t" });
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
    expect(lockFiles()).toEqual(["runtime.lock"]);
  });

  it("takes over a lock whose live pid does not echo the nonce (pid reuse)", async () => {
    writeLock({ pid: process.pid, nonce: "someone-else", startedAt: "2026-01-01T00:00:00.000Z", port: 1, token: "t" });
    const probe: LockProbe = async () => "a-different-nonce";
    const lock = await acquireRuntimeLock(stateDir, { probe, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
    expect(lockFiles()).toEqual(["runtime.lock"]);
  });

  it("takes over an unparsable lock after the starting window", async () => {
    writeLock("{not json");
    const lock = await acquireRuntimeLock(stateDir, { probe: silent, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
  });

  it("waits for a starting holder that publishes its endpoint, then refuses", async () => {
    const holder: RuntimeLockHolder = { pid: process.pid, nonce: "starting", startedAt: "2026-01-01T00:00:00.000Z" };
    writeLock(holder);
    setTimeout(() => writeLock({ ...holder, port: 5000, token: "t" }), 20);
    const probe: LockProbe = async (h) => (h.port !== undefined ? h.nonce : null);
    await expect(acquireRuntimeLock(stateDir, { probe, startingWindowMs: 2_000, retryIntervalMs: 5 })).rejects.toBeInstanceOf(
      RuntimeAlreadyRunningError,
    );
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("starting");
  });

  it("calls a starting holder that never publishes stale once the window ends", async () => {
    writeLock({ pid: process.pid, nonce: "stuck", startedAt: "2026-01-01T00:00:00.000Z" });
    const lock = await acquireRuntimeLock(stateDir, { probe: silent, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
  });
});

describe("the lock handle", () => {
  it("publishes the endpoint atomically, keeping the file owner-only", async () => {
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    await lock.publishEndpoint({ port: 4321, token: "tok" });
    expect(await readRuntimeLock(stateDir)).toEqual({
      pid: process.pid,
      nonce: lock.nonce,
      startedAt: lock.startedAt,
      port: 4321,
      token: "tok",
    });
    expect(statSync(lockPath(stateDir)).mode & 0o777).toBe(0o600);
    expect(lockFiles()).toEqual(["runtime.lock"]);
  });

  it("release removes the lock, and a new acquire then succeeds", async () => {
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    await lock.release();
    expect(existsSync(lockPath(stateDir))).toBe(false);
    await lock.release();
    const next = await acquireRuntimeLock(stateDir, { probe: echoing });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(next.nonce);
  });

  it("release leaves a lock that another runtime took over", async () => {
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    writeLock({ pid: process.pid, nonce: "successor", startedAt: "2026-01-01T00:00:00.000Z" });
    await lock.release();
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("successor");
  });
});

describe("runtimeLiveness", () => {
  it("reports not running without a lock, with a dead pid, or without a nonce echo", async () => {
    expect(await runtimeLiveness(stateDir, echoing)).toEqual({ running: false });
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    expect(await runtimeLiveness(stateDir, silent)).toEqual({ running: false });
    await lock.release();
    writeLock({ pid: deadPid(), nonce: "n", startedAt: "2026-01-01T00:00:00.000Z", port: 1, token: "t" });
    expect(await runtimeLiveness(stateDir, echoing)).toEqual({ running: false });
  });

  it("reports pid and port for a live holder", async () => {
    const lock = await acquireRuntimeLock(stateDir, { probe: echoing });
    await lock.publishEndpoint({ port: 6000, token: "t" });
    expect(await runtimeLiveness(stateDir, echoing)).toEqual({ running: true, pid: process.pid, port: 6000 });
  });
});
