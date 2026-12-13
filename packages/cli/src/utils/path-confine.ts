/**
 * Path confinement: is a path inside a root once symlinks are followed?
 *
 * Shared by the execution contract (which checks file parameters when a
 * request is accepted) and by the writers that check again right before
 * they write, so a symlink planted in between cannot move the write.
 */

import { lstatSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** True when anything, a dangling symlink included, is at `path`. */
export function occupied(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * `path` with every symlink in its existing part resolved; the missing tail
 * is kept as written. Throws on a dangling symlink, whose target cannot be
 * checked.
 */
export function realPathOf(path: string): string {
  const missing: string[] = [];
  let current = path;
  while (!occupied(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    missing.unshift(basename(current));
    current = parent;
  }
  return resolve(realpathSync(current), ...missing);
}

/** True when `path` is `root` or below it (both already resolved). */
export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** True when `path`, symlinks followed, stays inside `root`; false when it escapes or cannot be checked. */
export function staysInside(path: string, root: string): boolean {
  try {
    return isInside(realPathOf(resolve(path)), realPathOf(resolve(root)));
  } catch {
    return false;
  }
}

export class PathEscapeError extends Error {
  readonly code = "PATH_OUTSIDE_WORKSPACE";
  constructor(
    readonly path: string,
    readonly root: string,
  ) {
    super(`${path} is outside the workspace (${root}); nothing was written.`);
    this.name = "PathEscapeError";
  }
}

/** Throw `PathEscapeError` unless `path` stays inside `root`. */
export function assertInside(path: string, root: string): void {
  if (!staysInside(path, root)) throw new PathEscapeError(path, root);
}

/**
 * The path to write `path` at: its existing parent with every symlink
 * resolved now, plus its name. Writing there instead of at `path` means the
 * check and the write use the same symlink-free path. Throws
 * `PathEscapeError` when that path is outside `root`.
 *
 * Node has no `openat`, so a directory inside `root` swapped for a symlink
 * after this call can still move the write; `confirmLanded` catches that
 * afterwards. The bounds are a guard against an agent's mistakes, not a
 * sandbox against a process racing the runtime on purpose.
 */
export function confinedTarget(path: string, root: string): string {
  const target = join(realPathOf(dirname(resolve(path))), basename(path));
  if (!staysInside(target, root)) throw new PathEscapeError(path, root);
  return target;
}

/**
 * After writing `target` (from `confinedTarget`), make sure no symlink
 * appeared in its path while it was written. If one did, the bytes may have
 * gone elsewhere: remove what was written there and throw `PathEscapeError`.
 */
export async function confirmLanded(target: string, root: string): Promise<void> {
  let landed: string | undefined;
  try {
    landed = realPathOf(target);
  } catch {
    landed = undefined;
  }
  if (landed === target && staysInside(target, root)) return;
  await rm(target, { force: true });
  throw new PathEscapeError(target, root);
}
