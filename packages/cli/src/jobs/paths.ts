/**
 * Where the durable job state lives.
 *
 * The state directory holds the job journal, the runtime's single-writer
 * lock and the content-addressed artifact store. It resolves from an
 * explicit flag, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`
 * (`VIBEFRAME_CONFIG_HOME` or `~/.vibeframe`). Nothing here touches the disk
 * at import time, so commands that never use jobs create nothing.
 */

import { chmodSync, lstatSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { USER_CONFIG_DIR } from "../config/index.js";

export const RUNTIME_DIR_ENV = "VIBEFRAME_RUNTIME_DIR";

/** The state directory: flag, else env, else `<config home>/runtime`. */
export function resolveStateDir(flag?: string): string {
  const explicit = flag?.trim();
  if (explicit) return resolve(explicit);
  const fromEnv = process.env[RUNTIME_DIR_ENV]?.trim();
  if (fromEnv) return resolve(fromEnv);
  return resolve(USER_CONFIG_DIR, "runtime");
}

export class StateDirError extends Error {
  readonly code = "STATE_DIR_UNSAFE";
  constructor(
    readonly stateDir: string,
    reason: string,
  ) {
    super(`The runtime state directory ${stateDir} ${reason}; it is not used.`);
    this.name = "StateDirError";
  }
}

/**
 * Check that an existing state directory can be trusted: a real directory
 * (not a symlink), owned by this user, and writable by nobody else, so no
 * other user can plant a lock, a journal or an artifact in it. A directory
 * of ours that others can read is tightened to 0700 when `repair` is set
 * (the runtime, which owns it), and refused otherwise only if others can
 * write it. A missing directory passes: the runtime creates it owner-only.
 */
export function checkStateDir(stateDir: string, options: { repair?: boolean } = {}): void {
  let info;
  try {
    info = lstatSync(stateDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!info.isDirectory()) throw new StateDirError(stateDir, info.isSymbolicLink() ? "is a symlink" : "is not a directory");
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) throw new StateDirError(stateDir, `belongs to another user (uid ${info.uid})`);
  if ((info.mode & 0o077) === 0) return;
  if (options.repair) {
    chmodSync(stateDir, 0o700);
    return;
  }
  if ((info.mode & 0o022) !== 0) throw new StateDirError(stateDir, "is writable by other users");
}

/** Create the state directory (owner-only) if it does not exist yet, and check it (see `checkStateDir`). */
export async function ensureStateDir(stateDir: string): Promise<string> {
  checkStateDir(stateDir, { repair: true });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  checkStateDir(stateDir, { repair: true });
  return stateDir;
}

export const JOURNAL_FILE = "jobs.journal";

export function journalPath(stateDir: string): string {
  return join(stateDir, JOURNAL_FILE);
}

export function lockPath(stateDir: string): string {
  return join(stateDir, "runtime.lock");
}

export function artifactsDir(stateDir: string): string {
  return join(stateDir, "artifacts");
}

/** Where artifact bytes are staged before they are verified. */
export function artifactTempDir(stateDir: string): string {
  return join(artifactsDir(stateDir), "tmp");
}

/** The root of the verified, content-addressed entries. */
export function artifactShaDir(stateDir: string): string {
  return join(artifactsDir(stateDir), "sha256");
}

/** The execution policy and shared spend limit for this state directory (see `policy/policy.ts`). */
export const POLICY_FILE = "policy.json";

export function policyPath(stateDir: string): string {
  return join(stateDir, POLICY_FILE);
}

/** The execution API's bearer token, generated owner-only on first start and reused after (see `api/config.ts`). */
export const API_TOKEN_FILE = "api-token";
/** The approval token of the execution API: the only credential its approve route takes, owner-only like the API token. */
export const API_APPROVAL_TOKEN_FILE = "api-approval-token";

export function apiTokenPath(stateDir: string): string {
  return join(stateDir, API_TOKEN_FILE);
}

export function apiApprovalTokenPath(stateDir: string): string {
  return join(stateDir, API_APPROVAL_TOKEN_FILE);
}

/** The runtime-owned working directories of jobs and workflow runs submitted over the execution API. */
export function workspacesDir(stateDir: string): string {
  return join(stateDir, "workspaces");
}
