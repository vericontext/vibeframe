/**
 * The runtime's single-writer lock.
 *
 * `<stateDir>/runtime.lock` is created exclusively (`wx`, mode 0600) and
 * holds `{pid, nonce, startedAt}`; once the runtime listens it is rewritten
 * atomically with `{port, token}`. Only the holder writes the job journal.
 *
 * A second starter that finds the lock asks the injected `probe` to ping the
 * holder's endpoint. The holder is live only when the endpoint answers with
 * the nonce in the lock; a dead pid, a live pid that does not answer with
 * that nonce (pid reuse) or an unparsable lock is stale and is taken over.
 * The takeover renames the lock to a name unique to this starter, so of two
 * racers only one rename succeeds, and then creates a fresh lock with `wx`.
 */

import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, unlink } from "node:fs/promises";

import { ensureStateDir, lockPath } from "./paths.js";

/** What the lock file says about the runtime that holds it. */
export interface RuntimeLockHolder {
  pid: number;
  nonce: string;
  startedAt: string;
  /** Loopback port, present once the runtime listens. */
  port?: number;
  /** Per-runtime access token, present once the runtime listens. */
  token?: string;
}

/**
 * Ping the holder's endpoint and return the nonce it answers with, or
 * null/undefined when it does not answer (or has no endpoint yet).
 */
export type LockProbe = (holder: RuntimeLockHolder) => Promise<string | null | undefined>;

export interface AcquireLockOptions {
  probe: LockProbe;
  /** How long a live holder without an endpoint is treated as starting. */
  startingWindowMs?: number;
  /** Pause between probes while a holder is starting. */
  retryIntervalMs?: number;
}

export interface RuntimeLock {
  readonly stateDir: string;
  readonly path: string;
  readonly pid: number;
  readonly nonce: string;
  readonly startedAt: string;
  /** Atomically rewrite the lock with the endpoint clients connect to. */
  publishEndpoint(endpoint: { port: number; token: string }): Promise<void>;
  /** Remove the lock if it is still ours. Safe to call more than once. */
  release(): Promise<void>;
}

export class RuntimeAlreadyRunningError extends Error {
  readonly code = "RUNTIME_ALREADY_RUNNING";
  constructor(
    readonly pid: number,
    readonly stateDir: string,
  ) {
    super(`A runtime (pid ${pid}) is already running on ${stateDir}`);
    this.name = "RuntimeAlreadyRunningError";
  }
}

const DEFAULT_STARTING_WINDOW_MS = 5_000;
const DEFAULT_RETRY_INTERVAL_MS = 100;
/** Bound on create/takeover rounds, so a pathological race cannot spin. */
const MAX_ACQUIRE_ATTEMPTS = 8;

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function parseHolder(text: string): RuntimeLockHolder | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!Number.isInteger(v.pid) || (v.pid as number) <= 0) return null;
  if (typeof v.nonce !== "string" || v.nonce.length === 0) return null;
  if (typeof v.startedAt !== "string") return null;
  const holder: RuntimeLockHolder = { pid: v.pid as number, nonce: v.nonce, startedAt: v.startedAt };
  if (Number.isInteger(v.port)) holder.port = v.port as number;
  if (typeof v.token === "string") holder.token = v.token;
  return holder;
}

type LockRead = { kind: "missing" } | { kind: "unparsable" } | { kind: "holder"; holder: RuntimeLockHolder };

async function readLockFile(path: string): Promise<LockRead> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    if (errorCode(err) === "ENOENT") return { kind: "missing" };
    throw err;
  }
  const holder = parseHolder(text);
  return holder ? { kind: "holder", holder } : { kind: "unparsable" };
}

/** The lock's holder, or null when there is no lock or it cannot be parsed. */
export async function readRuntimeLock(stateDir: string): Promise<RuntimeLockHolder | null> {
  const read = await readLockFile(lockPath(stateDir));
  return read.kind === "holder" ? read.holder : null;
}

/** Whether a process with this pid exists (EPERM means it does, as another user). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM";
  }
}

async function probeEchoes(probe: LockProbe, holder: RuntimeLockHolder): Promise<boolean> {
  try {
    return (await probe(holder)) === holder.nonce;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

type Verdict = { kind: "live"; holder: RuntimeLockHolder } | { kind: "stale"; nonce: string | null } | { kind: "gone" };

/**
 * Decide whether the current lock is live or stale. A lock that is still
 * being written (unparsable) or a live holder that has not published its
 * endpoint yet gets the starting window before it is called stale.
 */
async function judgeLock(path: string, options: AcquireLockOptions): Promise<Verdict> {
  const windowMs = options.startingWindowMs ?? DEFAULT_STARTING_WINDOW_MS;
  const intervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const deadline = Date.now() + windowMs;
  for (;;) {
    const read = await readLockFile(path);
    if (read.kind === "missing") return { kind: "gone" };
    if (read.kind === "holder") {
      const { holder } = read;
      if (!pidAlive(holder.pid)) return { kind: "stale", nonce: holder.nonce };
      if (await probeEchoes(options.probe, holder)) return { kind: "live", holder };
      // A published endpoint that does not answer with the nonce is pid reuse
      // or a dead runtime; only a holder without an endpoint may be starting.
      if (holder.port !== undefined) return { kind: "stale", nonce: holder.nonce };
      if (Date.now() >= deadline) return { kind: "stale", nonce: holder.nonce };
    } else if (Date.now() >= deadline) {
      return { kind: "stale", nonce: null };
    }
    await sleep(intervalMs);
  }
}

/**
 * Move a stale lock out of the way. The rename target is unique to this
 * starter, so of two racers only one moves the file. If what was moved is
 * not the lock judged stale (another starter replaced it in between), it is
 * put back with `link`, which never overwrites.
 */
async function takeOver(path: string, staleNonce: string | null, ownNonce: string): Promise<void> {
  const moved = `${path}.stale.${ownNonce}`;
  try {
    await rename(path, moved);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return;
    throw err;
  }
  const read = await readLockFile(moved);
  const movedNonce = read.kind === "holder" ? read.holder.nonce : null;
  if (movedNonce !== staleNonce) {
    try {
      await link(moved, path);
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw err;
    }
  }
  await unlink(moved).catch(() => undefined);
}

async function writeExclusive(path: string, content: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (err) {
    if (errorCode(err) === "EEXIST") return false;
    throw err;
  }
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content, "utf-8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  return true;
}

/**
 * Become the single writer of `stateDir`. Throws `RuntimeAlreadyRunningError`
 * when a live runtime holds the lock.
 */
export async function acquireRuntimeLock(stateDir: string, options: AcquireLockOptions): Promise<RuntimeLock> {
  await ensureStateDir(stateDir);
  const path = lockPath(stateDir);
  const nonce = randomBytes(16).toString("hex");
  const startedAt = new Date().toISOString();
  const base: RuntimeLockHolder = { pid: process.pid, nonce, startedAt };

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    if (await writeExclusive(path, `${JSON.stringify(base)}\n`)) {
      return makeLock(stateDir, path, base);
    }
    const verdict = await judgeLock(path, options);
    if (verdict.kind === "live") throw new RuntimeAlreadyRunningError(verdict.holder.pid, stateDir);
    if (verdict.kind === "stale") await takeOver(path, verdict.nonce, nonce);
  }
  throw new Error(`Could not acquire the runtime lock at ${path}: it kept changing`);
}

function makeLock(stateDir: string, path: string, base: RuntimeLockHolder): RuntimeLock {
  const stillOurs = async () => {
    const read = await readLockFile(path);
    return read.kind === "holder" && read.holder.nonce === base.nonce;
  };
  return {
    stateDir,
    path,
    pid: base.pid,
    nonce: base.nonce,
    startedAt: base.startedAt,
    async publishEndpoint({ port, token }) {
      if (!(await stillOurs())) throw new Error(`The runtime lock at ${path} is no longer held by this process`);
      const temp = `${path}.${base.nonce}.tmp`;
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(`${JSON.stringify({ ...base, port, token })}\n`, "utf-8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    },
    async release() {
      if (await stillOurs()) await unlink(path).catch(() => undefined);
    },
  };
}

export interface RuntimeLiveness {
  running: boolean;
  pid?: number;
  port?: number;
}

/** Read-only liveness: is a runtime holding this state directory right now? */
export async function runtimeLiveness(stateDir: string, probe: LockProbe): Promise<RuntimeLiveness> {
  const holder = await readRuntimeLock(stateDir);
  if (!holder || !pidAlive(holder.pid)) return { running: false };
  if (!(await probeEchoes(probe, holder))) return { running: false };
  return { running: true, pid: holder.pid, ...(holder.port !== undefined ? { port: holder.port } : {}) };
}
