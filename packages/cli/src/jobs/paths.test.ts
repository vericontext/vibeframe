/**
 * State directory resolution: an explicit flag wins over
 * VIBEFRAME_RUNTIME_DIR, which wins over `<config home>/runtime`.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { USER_CONFIG_DIR } from "../config/index.js";
import { readRuntimeLock } from "./lock.js";
import { openJobStore } from "./store.js";
import { RUNTIME_DIR_ENV, StateDirError, artifactShaDir, artifactTempDir, checkStateDir, ensureStateDir, journalPath, lockPath, resolveStateDir } from "./paths.js";

const saved = process.env[RUNTIME_DIR_ENV];
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "vibe-paths-"));
  delete process.env[RUNTIME_DIR_ENV];
});

afterEach(() => {
  if (saved === undefined) delete process.env[RUNTIME_DIR_ENV];
  else process.env[RUNTIME_DIR_ENV] = saved;
  rmSync(scratch, { recursive: true, force: true });
});

describe("resolveStateDir", () => {
  it("defaults to <config home>/runtime", () => {
    expect(resolveStateDir()).toBe(resolve(USER_CONFIG_DIR, "runtime"));
  });

  it("prefers VIBEFRAME_RUNTIME_DIR over the default", () => {
    process.env[RUNTIME_DIR_ENV] = join(scratch, "from-env");
    expect(resolveStateDir()).toBe(join(scratch, "from-env"));
  });

  it("prefers the flag over the env and the default", () => {
    process.env[RUNTIME_DIR_ENV] = join(scratch, "from-env");
    expect(resolveStateDir(join(scratch, "from-flag"))).toBe(join(scratch, "from-flag"));
  });

  it("ignores a blank flag or env", () => {
    process.env[RUNTIME_DIR_ENV] = "  ";
    expect(resolveStateDir(" ")).toBe(resolve(USER_CONFIG_DIR, "runtime"));
  });

  it("creates nothing on resolve, and an owner-only directory on ensure", async () => {
    const dir = resolveStateDir(join(scratch, "state"));
    expect(existsSync(dir)).toBe(false);
    await ensureStateDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("places the journal, lock and artifact directories inside the state directory", () => {
    const dir = join(scratch, "state");
    expect(journalPath(dir)).toBe(join(dir, "jobs.journal"));
    expect(lockPath(dir)).toBe(join(dir, "runtime.lock"));
    expect(artifactTempDir(dir)).toBe(join(dir, "artifacts", "tmp"));
    expect(artifactShaDir(dir)).toBe(join(dir, "artifacts", "sha256"));
  });
});

describe("a state directory is trusted only when it is this user's own", () => {
  it("refuses a symlink in place of the directory, for the runtime and for readers", async () => {
    const real = join(scratch, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(scratch, "state");
    symlinkSync(real, link);
    await expect(ensureStateDir(link)).rejects.toBeInstanceOf(StateDirError);
    await expect(readRuntimeLock(link)).rejects.toMatchObject({ code: "STATE_DIR_UNSAFE" });
    expect(() => openJobStore(link, { readOnly: true })).toThrow(StateDirError);
    expect(existsSync(join(real, "jobs.journal"))).toBe(false);
  });

  it("refuses a directory other users can write before reading a lock planted in it", async () => {
    const dir = join(scratch, "state");
    mkdirSync(dir);
    chmodSync(dir, 0o777);
    writeFileSync(lockPath(dir), JSON.stringify({ pid: process.pid, nonce: "planted", startedAt: new Date().toISOString(), port: 1, token: "t" }));
    await expect(readRuntimeLock(dir)).rejects.toMatchObject({ code: "STATE_DIR_UNSAFE" });
  });

  it("tightens its own loose directory to 0700 when the runtime opens it", async () => {
    const dir = join(scratch, "state");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    expect(() => checkStateDir(dir)).not.toThrow();
    await ensureStateDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("refuses a directory owned by another user", () => {
    // Root owns / on every POSIX host this runs on; the check reads the owner, not the path.
    if (process.getuid?.() === 0 || process.getuid === undefined) return;
    expect(() => checkStateDir("/")).toThrow(/belongs to another user/);
  });
});
