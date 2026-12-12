/**
 * The content-addressed artifact store.
 *
 * Bytes are staged in `artifacts/tmp/<random>`, hashed (sha256) while they
 * are written, fsynced, and checked against the size and digest the
 * provider declared. Only bytes that pass are renamed into
 * `artifacts/sha256/<first 2 hex>/<hash>`, so no entry ever sits at an
 * address that does not match its bytes. A mismatch removes the staged file
 * and throws `ArtifactIntegrityError`. The job store records only the
 * reference (hash, bytes, MIME, path), never the bytes.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { detectMime } from "../execution/artifacts.js";
import { hashFile } from "../takes/take.js";
import { artifactShaDir, artifactTempDir } from "./paths.js";

export const ARTIFACT_INTEGRITY_FAILED = "ARTIFACT_INTEGRITY_FAILED";

export type ArtifactIntegrityReason = "size-mismatch" | "digest-mismatch" | "too-large";

/** The most a download may write when the provider declared no size: 4 GiB. */
export const MAX_ARTIFACT_BYTES = 4 * 1024 ** 3;

export class ArtifactIntegrityError extends Error {
  readonly code = ARTIFACT_INTEGRITY_FAILED;
  constructor(
    readonly reason: ArtifactIntegrityReason,
    readonly expected: string | number,
    readonly actual: string | number,
  ) {
    super(
      reason === "size-mismatch"
        ? `Artifact size mismatch: expected ${expected} bytes, received ${actual}`
        : reason === "too-large"
          ? `Artifact too large: more than ${expected} bytes; the download was stopped`
          : `Artifact digest mismatch: expected sha256 ${expected}, received ${actual}`,
    );
    this.name = "ArtifactIntegrityError";
  }
}

/** A verified store entry, as the job store records it. */
export interface ArtifactRef {
  sha256: string;
  bytes: number;
  mimeType: string;
  path: string;
}

export interface PutArtifactOptions {
  /** Size the provider declared (for example Content-Length). */
  declaredBytes?: number;
  /** sha256 hex digest the provider declared. */
  declaredSha256?: string;
  /** MIME type the provider declared; used only when the bytes do not identify one. */
  mimeType?: string;
  /** Upper bound when no size was declared. Default `MAX_ARTIFACT_BYTES`. */
  maxBytes?: number;
}

export type ArtifactSource = Uint8Array | AsyncIterable<Uint8Array>;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const MIME_HEAD_BYTES = 64;
const UNKNOWN_MIME = "application/octet-stream";

/** Where the entry for `hash` lives (whether or not it exists). */
export function artifactPath(stateDir: string, hash: string): string {
  if (!SHA256_HEX.test(hash)) throw new Error(`Not a sha256 hex digest: ${hash}`);
  return join(artifactShaDir(stateDir), hash.slice(0, 2), hash);
}

async function* chunksOf(source: ArtifactSource): AsyncIterable<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  yield* source;
}

/** Best effort: persist a rename by syncing the directory that holds it. */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Not every platform can fsync a directory; the rename itself is atomic.
  }
}

/**
 * Store bytes under their sha256 after checking them against what the
 * provider declared. Re-putting identical bytes reuses the existing entry.
 */
export async function putArtifact(stateDir: string, source: ArtifactSource, options: PutArtifactOptions = {}): Promise<ArtifactRef> {
  const tempDir = artifactTempDir(stateDir);
  await mkdir(tempDir, { recursive: true, mode: 0o700 });
  const tempPath = join(tempDir, randomBytes(16).toString("hex"));

  const hasher = createHash("sha256");
  let bytes = 0;
  let head = Buffer.alloc(0);
  // Stop as soon as the bytes pass what was declared (or the cap), before writing them.
  const limit = options.declaredBytes ?? options.maxBytes ?? MAX_ARTIFACT_BYTES;
  try {
    const handle = await open(tempPath, "wx", 0o600);
    try {
      for await (const chunk of chunksOf(source)) {
        if (bytes + chunk.length > limit) {
          throw options.declaredBytes !== undefined
            ? new ArtifactIntegrityError("size-mismatch", options.declaredBytes, `more than ${options.declaredBytes}`)
            : new ArtifactIntegrityError("too-large", limit, bytes + chunk.length);
        }
        hasher.update(chunk);
        if (head.length < MIME_HEAD_BYTES) {
          head = Buffer.concat([head, Buffer.from(chunk.subarray(0, MIME_HEAD_BYTES - head.length))]);
        }
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          offset += bytesWritten;
        }
        bytes += chunk.length;
      }
      await handle.sync();
    } finally {
      await handle.close();
    }

    const sha256 = hasher.digest("hex");
    if (options.declaredBytes !== undefined && bytes !== options.declaredBytes) {
      throw new ArtifactIntegrityError("size-mismatch", options.declaredBytes, bytes);
    }
    if (options.declaredSha256 !== undefined && sha256 !== options.declaredSha256.toLowerCase()) {
      throw new ArtifactIntegrityError("digest-mismatch", options.declaredSha256.toLowerCase(), sha256);
    }

    const finalPath = artifactPath(stateDir, sha256);
    await mkdir(dirname(finalPath), { recursive: true, mode: 0o700 });
    if ((await verifyArtifact(stateDir, sha256)).ok) {
      await unlink(tempPath);
    } else {
      // Missing, or present with bytes that no longer match: replace it.
      await rename(tempPath, finalPath);
      await syncDir(dirname(finalPath));
    }

    const detected = detectMime(head);
    const mimeType = detected !== UNKNOWN_MIME ? detected : (options.mimeType ?? UNKNOWN_MIME);
    return { sha256, bytes, mimeType, path: finalPath };
  } catch (err) {
    await rm(tempPath, { force: true });
    throw err;
  }
}

export interface ArtifactVerification {
  ok: boolean;
  expected: string;
  /** Digest of the bytes on disk, or null when the entry is missing. */
  actual: string | null;
  bytes: number;
}

/** Re-hash a stored entry and compare it with its address. */
export async function verifyArtifact(stateDir: string, hash: string): Promise<ArtifactVerification> {
  const path = artifactPath(stateDir, hash);
  try {
    const file = await hashFile(path);
    return { ok: file.sha256 === hash, expected: hash, actual: file.sha256, bytes: file.bytes };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, expected: hash, actual: null, bytes: 0 };
    throw err;
  }
}

/**
 * Remove staged files a crash left behind. Only the single writer calls
 * this, on runtime start, when no put can be in progress.
 */
export async function sweepTemp(stateDir: string): Promise<number> {
  const tempDir = artifactTempDir(stateDir);
  let names: string[];
  try {
    names = await readdir(tempDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  await Promise.all(names.map((name) => rm(join(tempDir, name), { recursive: true, force: true })));
  return names.length;
}
