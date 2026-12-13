/**
 * README.md names only commands that exist.
 *
 * The README separates what is available today, what is experimental and
 * what is planned. Every `vibe <group> <action>`, top-level `vibe
 * <command>` or bare `vibe <group>` named in code in the Available today
 * and Experimental sections must resolve in the live command schema: the list `vibe schema
 * --list` prints from the built CLI. The listing leaves out its own
 * `schema` and `help` commands, so a top-level name with no entry at all is
 * accepted only when `vibe schema <name>` describes it. Every `pnpm
 * <script>` named there must be a script of the root package.json.
 *
 * Spawns the built CLI hermetically, like cli-compat.test.ts.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(here, "../../../..");
const CLI = resolve(here, "../../dist/index.js");

const HERMETIC_ENV = { PATH: process.env.PATH ?? "", HOME: "/tmp/vibeframe-test-home" };
const HERMETIC_CWD = "/tmp";

const CHECKED_SECTIONS = ["Available today", "Experimental"] as const;
const REQUIRED_HEADINGS = ["Available today", "Experimental", "Planned"] as const;

/** pnpm's own commands, which are not package.json scripts. */
const PNPM_BUILTINS = new Set(["install", "add", "exec", "run", "dlx"]);

function vibe(args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], {
    encoding: "utf-8",
    env: HERMETIC_ENV,
    cwd: HERMETIC_CWD,
    timeout: 30_000,
  });
}

/** The `## ` sections of a Markdown document by heading, ignoring headings inside fenced code. */
function sections(markdown: string): Map<string, string> {
  const result = new Map<string, string>();
  let current: string | undefined;
  let body: string[] = [];
  let fenced = false;
  const close = () => {
    if (current !== undefined) result.set(current, body.join("\n"));
  };
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced ? /^## (.+?)\s*$/.exec(line) : null;
    if (heading) {
      close();
      current = heading[1];
      body = [];
    } else if (current !== undefined) {
      body.push(line);
    }
  }
  close();
  return result;
}

/** The text inside fenced code blocks and inline code spans. */
function codeOf(markdown: string): string[] {
  const chunks: string[] = [];
  const withoutFences = markdown.replace(/^\s*```[^\n]*\n([\s\S]*?)^\s*```\s*$/gm, (_match, code: string) => {
    chunks.push(code);
    return "";
  });
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) chunks.push(match[1]);
  return chunks;
}

/** Each `vibe <word> [<word>]` in the code, as its first two words. */
function vibeMentions(code: string): Array<{ text: string; words: [string, string | undefined] }> {
  const mentions: Array<{ text: string; words: [string, string | undefined] }> = [];
  for (const match of code.matchAll(/(?<![\w./~-])vibe[ \t]+([a-z][a-z0-9-]*)(?:[ \t]+([a-z][a-z0-9-]*))?/g)) {
    mentions.push({ text: match[0], words: [match[1], match[2]] });
  }
  return mentions;
}

/** Each `pnpm <script>` in the code. */
function pnpmMentions(code: string): string[] {
  return [...code.matchAll(/(?<![\w./-])pnpm[ \t]+([a-z][\w:-]*)/g)].map((match) => match[1]);
}

const readme = readFileSync(resolve(REPO, "README.md"), "utf-8");
const bySection = sections(readme);

describe("README.md", () => {
  it.each(REQUIRED_HEADINGS)("has the heading ## %s", (heading) => {
    expect(readme).toMatch(new RegExp(`^## ${heading}\\s*$`, "m"));
    expect(bySection.get(heading)?.trim().length ?? 0).toBeGreaterThan(0);
  });

  it("names in Available today and Experimental only vibe commands the live schema lists", () => {
    const listed = new Set((JSON.parse(vibe(["schema", "--list"])) as Array<{ path: string }>).map((entry) => entry.path));
    const groups = new Set([...listed].filter((path) => path.includes(".")).map((path) => path.split(".")[0]));
    const describable = new Map<string, boolean>();
    const resolves = (top: string, next: string | undefined): boolean => {
      if (next !== undefined && listed.has(`${top}.${next}`)) return true;
      if (listed.has(top)) return true;
      // A group named on its own (`vibe storyboard`) resolves; a group with
      // a word after it must name one of its listed actions.
      if (groups.has(top)) return next === undefined;
      // Not in the list at all: only a command the list leaves out by design
      // (`schema`, `help`), which `vibe schema <name>` still describes.
      if (!describable.has(top)) {
        let ok = true;
        try {
          vibe(["schema", top]);
        } catch {
          ok = false;
        }
        describable.set(top, ok);
      }
      return describable.get(top) === true;
    };

    for (const heading of CHECKED_SECTIONS) {
      const mentions = codeOf(bySection.get(heading) ?? "").flatMap(vibeMentions);
      expect(mentions.length, `no vibe command named under ## ${heading}`).toBeGreaterThan(0);
      const unresolved = mentions.filter(({ words }) => !resolves(words[0], words[1])).map(({ text }) => text);
      expect(unresolved, `vibe commands under ## ${heading} that the live schema does not list`).toEqual([]);
    }
  });

  it("names in Available today and Experimental only pnpm scripts the root package.json defines", () => {
    const scripts = (JSON.parse(readFileSync(resolve(REPO, "package.json"), "utf-8")) as { scripts: Record<string, string> }).scripts;
    for (const heading of CHECKED_SECTIONS) {
      const unknown = codeOf(bySection.get(heading) ?? "")
        .flatMap(pnpmMentions)
        .filter((name) => !PNPM_BUILTINS.has(name) && !(name in scripts));
      expect(unknown, `pnpm scripts under ## ${heading} that package.json does not define`).toEqual([]);
    }
  });
});

describe("README command extraction", () => {
  it("finds group and action words in code, and skips file names and flags", () => {
    expect(vibeMentions("vibe take list --beat dawn").map((m) => m.words)).toEqual([["take", "list"]]);
    expect(vibeMentions("vibe build film --dry-run").map((m) => m.words)).toEqual([["build", "film"]]);
    expect(vibeMentions("vibe doctor").map((m) => m.words)).toEqual([["doctor", undefined]]);
    expect(vibeMentions("vibe storyboard").map((m) => m.words)).toEqual([["storyboard", undefined]]);
    expect(vibeMentions('"vibe build . --stage all"').map((m) => m.words)).toEqual([["build", undefined]]);
    expect(vibeMentions("vibe.config.json ~/.vibeframe vibeframe-mcp pnpm vibe --help")).toEqual([]);
  });

  it("splits sections at ## headings outside fenced code only", () => {
    const parsed = sections("# T\n## A\none\n```\n## not a heading\n```\n## B\ntwo\n");
    expect([...parsed.keys()]).toEqual(["A", "B"]);
    expect(parsed.get("A")).toContain("## not a heading");
  });

  it("reads code from fences and inline spans, not prose", () => {
    const chunks = codeOf("Run `vibe doctor` now.\n\n```bash\nvibe setup\n```\n\nThe vibe guide is prose.\n");
    expect(chunks.flatMap(vibeMentions).map((m) => m.words[0]).sort()).toEqual(["doctor", "setup"]);
  });
});
