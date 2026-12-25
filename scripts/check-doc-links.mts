/**
 * @file scripts/check-doc-links.mts
 * @description Link check for the repository's Markdown and the site's deep links.
 *
 * Reports, and exits 1 on:
 *
 *  - a relative link in a tracked `.md` file whose target file does not exist,
 *  - a `#anchor` (same file or another `.md`) that no heading in the target produces,
 *  - a link from `apps/web` to `github.com/kiyeonjeon21/vibeframe/blob/main/<path>#anchor`
 *    whose file or anchor is gone (the landing page deep-links into the docs),
 *  - a page under `docs/` that cannot be reached from `docs/README.md` by
 *    following relative links, so every guide has a way in.
 *
 * Anchors follow GitHub's heading slugs. Code blocks and inline code are skipped.
 * Run `pnpm docs:check`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const ROOT = join(import.meta.dirname, "..");
/** Pages under docs/ that need no way in from the docs index. */
const UNLISTED = [/^docs\/examples\/.+\/scenes\//, /^docs\/examples\/.+\/STORYBOARD\.md$/];

const tracked = (pattern: string): string[] =>
  execFileSync("git", ["ls-files", "--", pattern], { cwd: ROOT, encoding: "utf-8" })
    .split("\n")
    .filter((path) => path && existsSync(join(ROOT, path)));

const markdown = tracked("*.md").filter((path) => path !== "CHANGELOG.md");
const errors: string[] = [];

/** The text outside fenced code blocks and inline code spans. */
function prose(text: string): string {
  return text.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");
}

/** GitHub's slug for a heading: lowercase, punctuation dropped, spaces to hyphens, repeats numbered. */
function anchorsOf(text: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  const body = text.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1[^\n]*$/gm, "");
  for (const match of body.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = match[1]
      .replace(/<[^>]+>/g, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  for (const match of body.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(match[1]);
  return anchors;
}

const anchorCache = new Map<string, Set<string>>();
function anchorsFor(path: string): Set<string> {
  let anchors = anchorCache.get(path);
  if (!anchors) {
    anchors = anchorsOf(readFileSync(join(ROOT, path), "utf-8"));
    anchorCache.set(path, anchors);
  }
  return anchors;
}

/** Resolve one link target from `from`; record an error when it does not resolve. Returns the target path. */
function resolveLink(from: string, raw: string, where: string): string | undefined {
  const target = raw.replace(/^<|>$/g, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const [pathPart, anchor] = target.split("#", 2);
  const path = pathPart ? normalize(join(dirname(from), decodeURIComponent(pathPart))) : from;
  if (path.startsWith("..")) {
    errors.push(`${where}: ${raw} points outside the repository`);
    return undefined;
  }
  if (!existsSync(join(ROOT, path))) {
    errors.push(`${where}: ${raw} - no such file ${path}`);
    return undefined;
  }
  if (anchor && path.endsWith(".md") && !anchorsFor(path).has(anchor.toLowerCase())) {
    errors.push(`${where}: ${raw} - ${path} has no heading #${anchor}`);
  }
  return path;
}

const linksFrom = new Map<string, string[]>();
for (const file of markdown) {
  const text = prose(readFileSync(join(ROOT, file), "utf-8"));
  const targets: string[] = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
      const path = resolveLink(file, match[1], `${file}:${index + 1}`);
      if (path) targets.push(path);
    }
  });
  linksFrom.set(file, targets);
}

// The landing page deep-links into files on main.
for (const file of new Set(tracked("apps/web/*.tsx").concat(tracked("apps/web/**/*.tsx")))) {
  const text = readFileSync(join(ROOT, file), "utf-8");
  for (const match of text.matchAll(/(?:REPO_URL\}\/(?:blob|tree)\/main\/|github\.com\/kiyeonjeon21\/vibeframe\/(?:blob|tree)\/main\/)([^"`'\s#]+)(#[^"`'\s]+)?/g)) {
    resolveLink("README.md", `${match[1]}${match[2] ?? ""}`, file);
  }
  for (const match of text.matchAll(/`\$\{(DOCS_[A-Z_]+_URL)\}(#[^`]+)`/g)) {
    const base = new RegExp(`const ${match[1]} = \`\\$\\{REPO_URL\\}/blob/main/([^\`]+)\``).exec(text)?.[1];
    if (base) resolveLink("README.md", `${base}${match[2]}`, file);
  }
}

// Every page under docs/ has a way in from the docs index.
const reachable = new Set<string>();
const queue = ["docs/README.md"];
while (queue.length > 0) {
  const next = queue.pop()!;
  if (reachable.has(next)) continue;
  reachable.add(next);
  for (const target of linksFrom.get(next) ?? []) {
    if (target.endsWith(".md")) queue.push(target);
    else if (existsSync(join(ROOT, target)) && statSync(join(ROOT, target)).isDirectory()) {
      for (const readme of ["README.md", "index.md"]) {
        const inside = join(target, readme);
        if (existsSync(join(ROOT, inside))) queue.push(inside);
      }
    }
  }
}
for (const file of markdown) {
  if (!file.startsWith("docs/") || reachable.has(file) || UNLISTED.some((pattern) => pattern.test(file))) continue;
  errors.push(`${file}: not reachable from docs/README.md`);
}

for (const error of errors) console.error(`error ${error}`);
console.log(`${markdown.length} Markdown files, ${errors.length} problems`);
process.exit(errors.length > 0 ? 1 : 0);
