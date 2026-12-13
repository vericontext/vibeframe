/**
 * Running an attempt that may replace the file an earlier attempt under an
 * outcome contract delivered.
 *
 * The earlier bytes are kept in the artifact store (content-addressed under
 * the runtime's state directory), never beside the user's file: the file is
 * removed only once the store holds exactly its recorded bytes, and put back
 * from the store when the attempt wrote nothing there. So a runtime that
 * dies mid-attempt leaves nothing extra in the user's directory, and the
 * earlier output can still be recovered from the store by its hash.
 */

import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, rm } from "node:fs/promises";

import { artifactPath, putArtifact } from "../jobs/artifact-store.js";
import { hashFile } from "../takes/take.js";
import { occupied } from "../utils/path-confine.js";

/** The delivered file an attempt may replace, with the hash recorded for it. */
export interface ReplaceableOutput {
  path: string;
  sha256: string;
  bytes?: number;
  mimeType?: string;
}

/**
 * Run `run` with the delivered file out of its way. The file is removed
 * only when it is a regular file that still holds the recorded bytes and
 * the artifact store holds them too; otherwise it is left alone (a changed
 * file is the user's, and the attempt's own output checks decide). When
 * `run` returns or throws without writing there, the recorded bytes are
 * copied back from the store.
 */
export async function replaceDuring<T>(stateDir: string, replace: ReplaceableOutput | undefined, run: () => Promise<T>): Promise<T> {
  if (!replace) return run();
  let removed = false;
  try {
    if ((await lstat(replace.path)).isFile() && (await hashFile(replace.path)).sha256 === replace.sha256) {
      const kept = artifactPath(stateDir, replace.sha256);
      if (!existsSync(kept)) {
        await putArtifact(stateDir, createReadStream(replace.path), {
          declaredSha256: replace.sha256,
          ...(replace.bytes !== undefined ? { declaredBytes: replace.bytes } : {}),
          ...(replace.mimeType !== undefined ? { mimeType: replace.mimeType } : {}),
        });
      }
      await rm(replace.path);
      removed = true;
    }
  } catch {
    // Nothing there to replace, or it could not be kept: the attempt meets the file as it is.
  }
  try {
    return await run();
  } finally {
    if (removed && !occupied(replace.path)) await copyFile(artifactPath(stateDir, replace.sha256), replace.path, constants.COPYFILE_EXCL);
  }
}
