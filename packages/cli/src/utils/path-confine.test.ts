/**
 * Path confinement: a write goes to the symlink-free path that was checked,
 * and a symlink swapped into that path while the bytes were written is
 * caught afterwards, with what was written removed.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PathEscapeError, confinedTarget, confirmLanded, staysInside } from "./path-confine.js";

let root: string;
let ws: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-confine-")));
  ws = join(root, "ws");
  outside = join(root, "outside");
  mkdirSync(join(ws, "renders"), { recursive: true });
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("confinedTarget", () => {
  it("returns the path through the real parent directory", () => {
    symlinkSync(join(ws, "renders"), join(ws, "alias"));
    expect(confinedTarget(join(ws, "alias", "clip.mp4"), ws)).toBe(join(ws, "renders", "clip.mp4"));
  });

  it("refuses a parent that resolves outside the root", () => {
    symlinkSync(outside, join(ws, "out"));
    expect(() => confinedTarget(join(ws, "out", "clip.mp4"), ws)).toThrow(PathEscapeError);
  });
});

describe("confirmLanded", () => {
  it("accepts a file written where it was checked", async () => {
    const target = confinedTarget(join(ws, "renders", "clip.mp4"), ws);
    writeFileSync(target, "bytes");
    await expect(confirmLanded(target, ws)).resolves.toBeUndefined();
    expect(existsSync(target)).toBe(true);
  });

  it("removes the bytes and throws when the directory became a symlink to outside during the write", async () => {
    const target = confinedTarget(join(ws, "renders", "clip.mp4"), ws);
    // The swap: the checked directory is moved away and replaced by a link to outside, then the write lands there.
    renameSync(join(ws, "renders"), join(ws, "renders-moved"));
    symlinkSync(outside, join(ws, "renders"));
    writeFileSync(target, "bytes");
    expect(readdirSync(outside)).toEqual(["clip.mp4"]);

    await expect(confirmLanded(target, ws)).rejects.toBeInstanceOf(PathEscapeError);
    expect(readdirSync(outside)).toEqual([]);
    expect(staysInside(join(ws, "renders", "x"), ws)).toBe(false);
  });
});
