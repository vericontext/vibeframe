/**
 * File access for an HTTP caller (an application on the execution API):
 * a file parameter must stay, symlinks followed, inside the job workspace,
 * the artifact store (inputs only) or one of the runtime's allowed roots.
 * Anything else is PATH_NOT_ALLOWED before the file is touched: an absolute
 * path outside, a `..` traversal out of a root, and a symlink inside a root
 * that resolves outside it.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ExitCode } from "../commands/output.js";
import { artifactsDir } from "../jobs/paths.js";
import type { ExecutionContext } from "./contract.js";
import { executeOperation, resolveFileParam, takeCommandFor, validateOperation, writeRootOf } from "./execute.js";
import { renderMockPng } from "./mock-image.js";

let root: string;
let stateDir: string;
let workspace: string;
let allowed: string;
let outside: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-exec-http-"));
  stateDir = join(root, "state");
  workspace = join(root, "workspace");
  allowed = join(root, "allowed");
  outside = join(root, "outside");
  for (const dir of [workspace, allowed, outside]) mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const http = (allowedRoots: string[] = [allowed]): ExecutionContext => ({ cwd: workspace, via: "http", stateDir, allowedRoots });

function refusedPath(result: { path: string } | { failure: { code: string } }): string {
  return "failure" in result ? result.failure.code : "accepted";
}

describe("http file parameters", () => {
  it("accepts a path in the job workspace and in an allowed root, and an input in the artifact store", () => {
    expect(resolveFileParam("output", "card.png", http(), "output")).toEqual({ path: join(workspace, "card.png") });
    expect(resolveFileParam("output", join(allowed, "nested", "card.png"), http(), "output")).toEqual({ path: join(allowed, "nested", "card.png") });
    mkdirSync(artifactsDir(stateDir), { recursive: true });
    const stored = join(artifactsDir(stateDir), "ab", "abcd.png");
    expect(resolveFileParam("input", stored, http(), "input")).toEqual({ path: stored });
  });

  it("refuses an absolute path outside every root with PATH_NOT_ALLOWED naming the parameter and the path", () => {
    const target = join(outside, "secret.png");
    writeFileSync(target, "not for the caller");
    const refused = resolveFileParam("input", target, http(), "input");
    if (!("failure" in refused)) throw new Error("expected a refusal");
    expect(refused.failure.code).toBe("PATH_NOT_ALLOWED");
    expect(refused.failure.exitCode).toBe(ExitCode.USAGE);
    expect(refused.failure.data).toEqual({ parameter: "input", path: target });
    expect(refusedPath(resolveFileParam("output", join(outside, "out.png"), http(), "output"))).toBe("PATH_NOT_ALLOWED");
  });

  it("refuses an absolute path outside the workspace when no root is allowed", () => {
    expect(refusedPath(resolveFileParam("output", join(allowed, "card.png"), http([]), "output"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("input", join(outside, "a.png"), http([]), "input"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("output", "card.png", http([]), "output"))).toBe("accepted");
  });

  it("refuses a .. traversal out of the workspace and out of an allowed root", () => {
    expect(refusedPath(resolveFileParam("output", "../outside/card.png", http(), "output"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("output", join(allowed, "..", "outside", "card.png"), http(), "output"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("input", `${allowed}/../outside/a.png`, http(), "input"))).toBe("PATH_NOT_ALLOWED");
  });

  it("refuses a symlink inside an allowed root or the workspace that resolves outside them", () => {
    symlinkSync(outside, join(allowed, "link"));
    symlinkSync(outside, join(workspace, "link"));
    writeFileSync(join(outside, "a.png"), renderMockPng({ prompt: "x", width: 8, height: 8 }));
    expect(refusedPath(resolveFileParam("output", join(allowed, "link", "card.png"), http(), "output"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("input", join(allowed, "link", "a.png"), http(), "input"))).toBe("PATH_NOT_ALLOWED");
    expect(refusedPath(resolveFileParam("output", "link/card.png", http(), "output"))).toBe("PATH_NOT_ALLOWED");
  });

  it("refuses an output in the artifact store: only inputs may name it", () => {
    mkdirSync(artifactsDir(stateDir), { recursive: true });
    expect(refusedPath(resolveFileParam("output", join(artifactsDir(stateDir), "planted.png"), http(), "output"))).toBe("PATH_NOT_ALLOWED");
  });

  it("refuses an input outside the roots before probing it: a missing file is PATH_NOT_ALLOWED, not NOT_FOUND", async () => {
    const validated = await validateOperation({ operation: "media.inspect", params: { input: join(outside, "missing.mp4") } }, http());
    expect(validated.ok ? "ok" : validated.failure.code).toBe("PATH_NOT_ALLOWED");
    const inside = await validateOperation({ operation: "media.inspect", params: { input: join(allowed, "missing.mp4") } }, http());
    expect(inside.ok ? "ok" : inside.failure.code).toBe("NOT_FOUND");
  });

  it("writes a mock image into an allowed root, and writes nothing for a refused output", async () => {
    const params = { provider: "mock", prompt: "a title card", width: 32, height: 18 };
    const written = await executeOperation({ operation: "image.generate", params: { ...params, output: join(allowed, "card.png") } }, http());
    expect(written.ok ? written.receipt.status : written.failure.code).toBe("completed");
    expect(existsSync(join(allowed, "card.png"))).toBe(true);

    const refused = await executeOperation({ operation: "image.generate", params: { ...params, output: join(outside, "card.png") } }, http());
    expect(refused.ok ? "ran" : refused.failure.code).toBe("PATH_NOT_ALLOWED");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("confines an http write to the root that allowed it and labels its takes as the API", () => {
    expect(writeRootOf(join(allowed, "card.png"), http())).toBe(allowed);
    expect(writeRootOf(join(workspace, "card.png"), http())).toBe(workspace);
    expect(writeRootOf(join(workspace, "card.png"), { cwd: workspace, via: "mcp" })).toBe(workspace);
    expect(writeRootOf(join(outside, "card.png"), { cwd: workspace, via: "cli" })).toBeUndefined();
    expect(takeCommandFor("http", "job submit", "job_submit")).toBe("POST /v1/jobs");
    expect(takeCommandFor("mcp", "job submit", "job_submit")).toBe("job_submit");
    expect(takeCommandFor("cli", "job submit", "job_submit")).toBe("job submit");
  });
});
