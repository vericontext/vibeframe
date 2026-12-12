/**
 * The single-writer lock: a live holder refuses a second acquire, while a
 * dead pid, a reused pid (a process started after the lock was written), or
 * an unparsable lock is taken over. A live original holder that does not
 * answer is never taken over.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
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

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(dirname(stateDir), { recursive: true, force: true });
});

/** A live process other than this one, started now, to stand in for another runtime. */
function livePid(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  children.push(child);
  if (!child.pid) throw new Error("could not spawn a child process");
  return child.pid;
}

/** A lock time after the holder's process started, as a real runtime writes it. */
const justNow = () => new Date(Date.now() + 1_000).toISOString();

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
    const holder: RuntimeLockHolder = { pid: livePid(), nonce: "starting", startedAt: justNow() };
    writeLock(holder);
    setTimeout(() => writeLock({ ...holder, port: 5000, token: "t" }), 20);
    const probe: LockProbe = async (h) => (h.port !== undefined ? h.nonce : null);
    await expect(acquireRuntimeLock(stateDir, { probe, startingWindowMs: 2_000, retryIntervalMs: 5 })).rejects.toBeInstanceOf(
      RuntimeAlreadyRunningError,
    );
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("starting");
  });

  it("takes over a lock left by a runtime in this process that is gone", async () => {
    writeLock({ pid: process.pid, nonce: "stuck", startedAt: "2026-01-01T00:00:00.000Z" });
    const lock = await acquireRuntimeLock(stateDir, { probe: silent, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
  });

  it("takes over a live pid that started after the lock was written (pid reuse), read with ps", async () => {
    writeLock({ pid: livePid(), nonce: "old", startedAt: "2026-01-01T00:00:00.000Z", port: 1, token: "t" });
    const lock = await acquireRuntimeLock(stateDir, { probe: silent, ...fast });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe(lock.nonce);
  });

  it("never takes over a live original holder that stops answering (busy or hung), and leaves its lock alone", async () => {
    const pid = livePid();
    writeLock({ pid, nonce: "busy", startedAt: justNow(), port: 1, token: "t" });
    const attempt = acquireRuntimeLock(stateDir, { probe: silent, ...fast });
    await expect(attempt).rejects.toBeInstanceOf(RuntimeAlreadyRunningError);
    await expect(attempt).rejects.toMatchObject({ code: "RUNTIME_ALREADY_RUNNING", pid, responding: false });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("busy");
    expect(lockFiles()).toEqual(["runtime.lock"]);
  });

  it("never takes over a live original holder that has not published an endpoint yet", async () => {
    writeLock({ pid: livePid(), nonce: "starting-slowly", startedAt: justNow() });
    await expect(acquireRuntimeLock(stateDir, { probe: silent, ...fast })).rejects.toMatchObject({ responding: false });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("starting-slowly");
  });

  it("does not treat an answer with another nonce as proof the live holder is gone", async () => {
    writeLock({ pid: livePid(), nonce: "mine", startedAt: justNow(), port: 1, token: "t" });
    const probe: LockProbe = async () => "someone-else";
    await expect(acquireRuntimeLock(stateDir, { probe, ...fast })).rejects.toMatchObject({ responding: false });
    expect((await readRuntimeLock(stateDir))?.nonce).toBe("mine");
  });

  it("refuses when the holder's start time cannot be read and it does not answer", async () => {
    writeLock({ pid: livePid(), nonce: "unknown", startedAt: "2026-01-01T00:00:00.000Z", port: 1, token: "t" });
    const attempt = acquireRuntimeLock(stateDir, { probe: silent, processStartedAt: () => undefined, ...fast });
    await expect(attempt).rejects.toMatchObject({ responding: false });
  });

  it("accepts a holder that answers again within the window (a blocked event loop that recovers)", async () => {
    const pid = livePid();
    writeLock({ pid, nonce: "slow", startedAt: justNow(), port: 1, token: "t" });
    let calls = 0;
    const probe: LockProbe = async (h) => (++calls >= 3 ? h.nonce : null);
    await expect(acquireRuntimeLock(stateDir, { probe, startingWindowMs: 2_000, retryIntervalMs: 5 })).rejects.toMatchObject({
      pid,
      responding: true,
    });
    expect(calls).toBeGreaterThanOrEqual(3);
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
