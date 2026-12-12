/**
 * State directory resolution: an explicit flag wins over
 * VIBEFRAME_RUNTIME_DIR, which wins over `<config home>/runtime`.
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { USER_CONFIG_DIR } from "../config/index.js";
import { RUNTIME_DIR_ENV, artifactShaDir, artifactTempDir, ensureStateDir, journalPath, lockPath, resolveStateDir } from "./paths.js";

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
