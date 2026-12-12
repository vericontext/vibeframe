/**
 * The runtime's single-writer lock.
 *
 * `<stateDir>/runtime.lock` is created exclusively (`wx`, mode 0600) and
 * holds `{pid, nonce, startedAt}`; once the runtime listens it is rewritten
 * atomically with `{port, token}` and, when the execution API listens too,
 * `{api: {host, port}}`. Only the holder writes the job journal.
 *
 * A second starter that finds the lock decides from the holder's process,
 * never from silence. The lock is stale, and taken over, only when its pid
 * is gone, when that pid now belongs to a process started after the lock
 * was written (pid reuse), or when the lock cannot be parsed after the
 * starting window. A holder whose endpoint answers with the lock's nonce is
 * live. A holder whose original process is still alive but does not answer
 * (busy, blocked, hung or still starting) is never replaced: after the
 * starting window the starter refuses, so two writers cannot share the
 * journal. The takeover renames the lock to a name unique to this starter,
 * so of two racers only one rename succeeds, and then creates a fresh lock
 * with `wx`.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, open, readFile, rename, unlink } from "node:fs/promises";

import { checkStateDir, ensureStateDir, lockPath } from "./paths.js";

/** What the lock file says about the runtime that holds it. */
export interface RuntimeLockHolder {
  pid: number;
  nonce: string;
  startedAt: string;
  /** Loopback port, present once the runtime listens. */
  port?: number;
  /** Per-runtime access token, present once the runtime listens. */
  token?: string;
  /** Where the execution API listens; absent on a lock written before it existed. */
  api?: RuntimeApiEndpoint;
}

/** The host and port of the runtime's HTTP execution API. */
export interface RuntimeApiEndpoint {
  host: string;
  port: number;
}

/**
 * Ping the holder's endpoint and return the nonce it answers with, or
 * null/undefined when it does not answer (or has no endpoint yet).
 */
export type LockProbe = (holder: RuntimeLockHolder) => Promise<string | null | undefined>;

export interface AcquireLockOptions {
  probe: LockProbe;
  /** When the process with this pid started, or undefined when that cannot be read. Default: `ps`. */
  processStartedAt?: (pid: number) => Date | undefined;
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
  publishEndpoint(endpoint: { port: number; token: string; api?: RuntimeApiEndpoint }): Promise<void>;
  /** Remove the lock if it is still ours. Safe to call more than once. */
  release(): Promise<void>;
  /** Stop holding the lock without touching its file, as a crash leaves it (tests simulate crashes with this). */
  forget(): void;
}

/**
 * The nonces of the locks this process holds right now. A lock naming this
 * process's pid with a nonce not in here was left by a runtime in this
 * process that is gone, so it is stale; no probe or `ps` is needed.
 */
const heldHere = new Set<string>();

export class RuntimeAlreadyRunningError extends Error {
  readonly code = "RUNTIME_ALREADY_RUNNING";
  constructor(
    readonly pid: number,
    readonly stateDir: string,
    /** False when the holder is alive but did not answer within the starting window. */
    readonly responding = true,
  ) {
    super(
      responding
        ? `A runtime (pid ${pid}) is already running on ${stateDir}`
        : `A runtime (pid ${pid}) holds ${stateDir} but did not answer; it may be busy or hung, and a live runtime is never replaced`,
    );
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
  const api = v.api as Record<string, unknown> | null | undefined;
  if (api && typeof api === "object" && typeof api.host === "string" && Number.isInteger(api.port)) {
    holder.api = { host: api.host, port: api.port as number };
  }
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
  // A lock in a directory someone else controls could send clients (and their token) anywhere.
  checkStateDir(stateDir);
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

/** When `pid` started, read with `ps` (macOS and Linux); undefined when it cannot be read. */
export function psStartedAt(pid: number): Date | undefined {
  try {
    const text = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf-8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
    if (!text) return undefined;
    const at = new Date(text);
    return Number.isNaN(at.getTime()) ? undefined : at;
  } catch {
    return undefined;
  }
}

/**
 * True only when the pid provably belongs to another process now: one that
 * started after the lock was written. `ps` reports whole seconds, rounded
 * down, so the holder's own process never looks newer than its lock.
 */
function pidReused(holder: RuntimeLockHolder, startedAtOf: (pid: number) => Date | undefined): boolean {
  const lockedAt = Date.parse(holder.startedAt);
  if (Number.isNaN(lockedAt)) return false;
  const started = startedAtOf(holder.pid);
  return started !== undefined && started.getTime() > lockedAt;
}

type Verdict =
  | { kind: "live"; holder: RuntimeLockHolder }
  | { kind: "unresponsive"; holder: RuntimeLockHolder }
  | { kind: "stale"; nonce: string | null }
  | { kind: "gone" };

/**
 * Decide whether the current lock is live, stale or held by a live process
 * that does not answer. Silence alone never makes a lock stale: only a dead
 * or reused pid does, or a lock still unparsable when the window ends.
 */
async function judgeLock(path: string, options: AcquireLockOptions): Promise<Verdict> {
  const windowMs = options.startingWindowMs ?? DEFAULT_STARTING_WINDOW_MS;
  const intervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const startedAtOf = options.processStartedAt ?? psStartedAt;
  const deadline = Date.now() + windowMs;
  for (;;) {
    const read = await readLockFile(path);
    if (read.kind === "missing") return { kind: "gone" };
    if (read.kind === "holder") {
      const { holder } = read;
      if (!pidAlive(holder.pid)) return { kind: "stale", nonce: holder.nonce };
      if (holder.pid === process.pid && !heldHere.has(holder.nonce)) return { kind: "stale", nonce: holder.nonce };
      if (await probeEchoes(options.probe, holder)) return { kind: "live", holder };
      if (pidReused(holder, startedAtOf)) return { kind: "stale", nonce: holder.nonce };
      if (Date.now() >= deadline) return { kind: "unresponsive", holder };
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
    if (verdict.kind === "unresponsive") throw new RuntimeAlreadyRunningError(verdict.holder.pid, stateDir, false);
    if (verdict.kind === "stale") await takeOver(path, verdict.nonce, nonce);
  }
  throw new Error(`Could not acquire the runtime lock at ${path}: it kept changing`);
}

function makeLock(stateDir: string, path: string, base: RuntimeLockHolder): RuntimeLock {
  heldHere.add(base.nonce);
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
    async publishEndpoint({ port, token, api }) {
      if (!(await stillOurs())) throw new Error(`The runtime lock at ${path} is no longer held by this process`);
      const temp = `${path}.${base.nonce}.tmp`;
      const handle = await open(temp, "w", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(`${JSON.stringify({ ...base, port, token, ...(api ? { api } : {}) })}\n`, "utf-8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, path);
    },
    async release() {
      heldHere.delete(base.nonce);
      if (await stillOurs()) await unlink(path).catch(() => undefined);
    },
    forget() {
      heldHere.delete(base.nonce);
    },
  };
}

export interface RuntimeLiveness {
  running: boolean;
  pid?: number;
  port?: number;
  /** Where the execution API listens, when the lock records it. */
  api?: RuntimeApiEndpoint;
}

/** Read-only liveness: is a runtime holding this state directory right now? */
export async function runtimeLiveness(stateDir: string, probe: LockProbe): Promise<RuntimeLiveness> {
  const holder = await readRuntimeLock(stateDir);
  if (!holder || !pidAlive(holder.pid)) return { running: false };
  if (!(await probeEchoes(probe, holder))) return { running: false };
  return {
    running: true,
    pid: holder.pid,
    ...(holder.port !== undefined ? { port: holder.port } : {}),
    ...(holder.api !== undefined ? { api: holder.api } : {}),
  };
}
