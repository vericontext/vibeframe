/**
 * The content-addressed artifact store: bytes land at their sha256 only
 * after the declared size and digest check, and a mismatch leaves neither a
 * store entry nor a staged file behind.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ARTIFACT_INTEGRITY_FAILED,
  ArtifactIntegrityError,
  artifactPath,
  putArtifact,
  sweepTemp,
  verifyArtifact,
} from "./artifact-store.js";
import { artifactShaDir, artifactTempDir } from "./paths.js";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "vibe-artifacts-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const bytes = Buffer.concat([PNG_HEAD, Buffer.from("pretend image body")]);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Every regular file under `dir`, recursively. */
function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

async function* streamOf(...chunks: Buffer[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

describe("putArtifact", () => {
  it("stores bytes at the sha256 of their content with size and MIME", async () => {
    const ref = await putArtifact(stateDir, bytes, { declaredBytes: bytes.length, declaredSha256: sha(bytes) });
    expect(ref).toEqual({ sha256: sha(bytes), bytes: bytes.length, mimeType: "image/png", path: artifactPath(stateDir, sha(bytes)) });
    expect(ref.path).toBe(join(artifactShaDir(stateDir), sha(bytes).slice(0, 2), sha(bytes)));
    expect(sha(readFileSync(ref.path))).toBe(ref.sha256);
    expect(listFiles(artifactTempDir(stateDir))).toEqual([]);
  });

  it("hashes a chunked stream the same way", async () => {
    const ref = await putArtifact(stateDir, streamOf(bytes.subarray(0, 3), bytes.subarray(3)), { declaredBytes: bytes.length });
    expect(ref.sha256).toBe(sha(bytes));
    expect(ref.mimeType).toBe("image/png");
  });

  it("falls back to the declared MIME only when the bytes identify none", async () => {
    const text = Buffer.from("plain bytes");
    expect((await putArtifact(stateDir, text, { mimeType: "text/plain" })).mimeType).toBe("text/plain");
    expect((await putArtifact(stateDir, bytes, { mimeType: "image/jpeg" })).mimeType).toBe("image/png");
  });

  it("refuses truncated bytes against declaredBytes and leaves no entry and no staged file", async () => {
    const truncated = bytes.subarray(0, bytes.length - 4);
    const put = putArtifact(stateDir, truncated, { declaredBytes: bytes.length });
    await expect(put).rejects.toBeInstanceOf(ArtifactIntegrityError);
    await expect(put).rejects.toMatchObject({
      code: ARTIFACT_INTEGRITY_FAILED,
      reason: "size-mismatch",
      expected: bytes.length,
      actual: truncated.length,
    });
    expect(listFiles(artifactShaDir(stateDir))).toEqual([]);
    expect(listFiles(artifactTempDir(stateDir))).toEqual([]);
  });

  it("refuses bytes whose digest is not the declared sha256 and leaves nothing behind", async () => {
    const corrupted = Buffer.from(bytes);
    corrupted[corrupted.length - 1] ^= 0xff;
    const put = putArtifact(stateDir, corrupted, { declaredBytes: bytes.length, declaredSha256: sha(bytes) });
    await expect(put).rejects.toBeInstanceOf(ArtifactIntegrityError);
    await expect(put).rejects.toMatchObject({ code: ARTIFACT_INTEGRITY_FAILED, reason: "digest-mismatch", expected: sha(bytes) });
    expect(listFiles(artifactShaDir(stateDir))).toEqual([]);
    expect(listFiles(artifactTempDir(stateDir))).toEqual([]);
  });

  it("is idempotent for the same bytes", async () => {
    const first = await putArtifact(stateDir, bytes);
    const second = await putArtifact(stateDir, bytes);
    expect(second).toEqual(first);
    expect(listFiles(artifactShaDir(stateDir))).toEqual([first.path]);
    expect(listFiles(artifactTempDir(stateDir))).toEqual([]);
  });

  it("replaces an existing entry whose bytes no longer match its address", async () => {
    const ref = await putArtifact(stateDir, bytes);
    writeFileSync(ref.path, "tampered");
    await putArtifact(stateDir, bytes);
    expect((await verifyArtifact(stateDir, ref.sha256)).ok).toBe(true);
  });
});

describe("verifyArtifact", () => {
  it("confirms an intact entry", async () => {
    const ref = await putArtifact(stateDir, bytes);
    expect(await verifyArtifact(stateDir, ref.sha256)).toEqual({ ok: true, expected: ref.sha256, actual: ref.sha256, bytes: bytes.length });
  });

  it("detects bytes changed on disk", async () => {
    const ref = await putArtifact(stateDir, bytes);
    const changed = Buffer.from("changed on disk");
    writeFileSync(ref.path, changed);
    expect(await verifyArtifact(stateDir, ref.sha256)).toEqual({
      ok: false,
      expected: ref.sha256,
      actual: sha(changed),
      bytes: changed.length,
    });
  });

  it("reports a missing entry", async () => {
    const hash = sha(bytes);
    expect(await verifyArtifact(stateDir, hash)).toEqual({ ok: false, expected: hash, actual: null, bytes: 0 });
  });

  it("rejects an address that is not a sha256 digest", () => {
    expect(() => artifactPath(stateDir, "../../etc/passwd")).toThrow(/sha256/);
  });
});

describe("sweepTemp", () => {
  it("removes staged files a crash left behind and keeps stored entries", async () => {
    const ref = await putArtifact(stateDir, bytes);
    mkdirSync(artifactTempDir(stateDir), { recursive: true });
    writeFileSync(join(artifactTempDir(stateDir), "leftover"), "partial");
    expect(await sweepTemp(stateDir)).toBe(1);
    expect(listFiles(artifactTempDir(stateDir))).toEqual([]);
    expect(existsSync(ref.path)).toBe(true);
  });

  it("is a no-op when nothing was ever staged", async () => {
    expect(await sweepTemp(join(stateDir, "fresh"))).toBe(0);
  });
});

describe("bounded downloads", () => {
  /** A source of `count` chunks of `size` bytes that counts how many were taken. */
  function counted(count: number, size: number): { source: AsyncIterable<Uint8Array>; pulled: () => number } {
    let pulled = 0;
    return {
      source: (async function* () {
        for (let i = 0; i < count; i++) {
          pulled += 1;
          yield new Uint8Array(size).fill(i);
        }
      })(),
      pulled: () => pulled,
    };
  }

  it("stops at the first chunk past the declared size, without reading the rest", async () => {
    const { source, pulled } = counted(1_000, 8);
    await expect(putArtifact(stateDir, source, { declaredBytes: 12 })).rejects.toMatchObject({ code: ARTIFACT_INTEGRITY_FAILED, reason: "size-mismatch" });
    expect(pulled()).toBe(2);
    expect(readdirSync(artifactTempDir(stateDir))).toEqual([]);
  });

  it("stops at the cap when the provider declared no size", async () => {
    const { source, pulled } = counted(1_000, 8);
    await expect(putArtifact(stateDir, source, { maxBytes: 20 })).rejects.toMatchObject({ reason: "too-large" });
    expect(pulled()).toBe(3);
    expect(readdirSync(artifactTempDir(stateDir))).toEqual([]);
  });

  it("stores an entry readable by its owner only", async () => {
    const ref = await putArtifact(stateDir, new Uint8Array([1, 2, 3]));
    expect(statSync(ref.path).mode & 0o077).toBe(0);
  });
});
