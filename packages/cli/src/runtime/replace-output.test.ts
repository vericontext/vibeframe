/**
 * An attempt that may replace an earlier attempt's delivered output keeps
 * the earlier bytes in the artifact store, never in a hidden file beside the
 * user's output, so a runtime that dies mid-attempt leaves nothing extra in
 * the user's directory.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { artifactPath } from "../jobs/artifact-store.js";
import { replaceDuring } from "./replace-output.js";

let root: string;
let stateDir: string;
let work: string;
let output: string;
const earlier = Buffer.from("the earlier attempt's output");
const sha256 = createHash("sha256").update(earlier).digest("hex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-replace-"));
  stateDir = join(root, "state");
  work = join(root, "work");
  mkdirSync(work);
  output = join(work, "clip.mp4");
  writeFileSync(output, earlier);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("replaceDuring", () => {
  it("puts nothing beside the user's output while the attempt runs, and keeps the earlier bytes in the store", async () => {
    let during: string[] = [];
    await replaceDuring(stateDir, { path: output, sha256, bytes: earlier.length }, async () => {
      during = readdirSync(work);
      writeFileSync(output, "the new attempt's output");
    });
    expect(during).toEqual([]);
    expect(readFileSync(artifactPath(stateDir, sha256))).toEqual(earlier);
    expect(readFileSync(output, "utf-8")).toBe("the new attempt's output");
    expect(readdirSync(work)).toEqual(["clip.mp4"]);
  });

  it("puts the earlier bytes back when the attempt writes nothing, or throws", async () => {
    await replaceDuring(stateDir, { path: output, sha256 }, async () => undefined);
    expect(readFileSync(output)).toEqual(earlier);

    await expect(
      replaceDuring(stateDir, { path: output, sha256 }, async () => {
        throw new Error("the provider failed");
      }),
    ).rejects.toThrow("the provider failed");
    expect(readFileSync(output)).toEqual(earlier);
    expect(readdirSync(work)).toEqual(["clip.mp4"]);
  });

  it("leaves a file that no longer holds the recorded bytes where it is", async () => {
    writeFileSync(output, "the user changed it");
    let present = false;
    await replaceDuring(stateDir, { path: output, sha256 }, async () => {
      present = existsSync(output);
    });
    expect(present).toBe(true);
    expect(readFileSync(output, "utf-8")).toBe("the user changed it");
    expect(existsSync(artifactPath(stateDir, sha256))).toBe(false);
  });
});
