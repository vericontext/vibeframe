/**
 * Path confinement: is a path inside a root once symlinks are followed?
 *
 * Shared by the execution contract (which checks file parameters when a
 * request is accepted) and by the writers that check again right before
 * they write, so a symlink planted in between cannot move the write.
 */

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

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
