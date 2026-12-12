/**
 * Where the durable job state lives.
 *
 * The state directory holds the job journal, the runtime's single-writer
 * lock and the content-addressed artifact store. It resolves from an
 * explicit flag, else `VIBEFRAME_RUNTIME_DIR`, else `<config home>/runtime`
 * (`VIBEFRAME_CONFIG_HOME` or `~/.vibeframe`). Nothing here touches the disk
 * at import time, so commands that never use jobs create nothing.
 */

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

/** Create the state directory (owner-only) if it does not exist yet. */
export async function ensureStateDir(stateDir: string): Promise<string> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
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
