/**
 * CLI compatibility: every command path `vibe schema --list` printed before
 * the execution contract was added (base bf7ec34) is still listed, and the
 * contract's discovery and execution commands, and the durable job and
 * runtime commands, are listed beside them with a cost tier and a product
 * surface. Spawns the built CLI hermetically, like
 * envelope-snapshots.test.ts.
 */

import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, "../../dist/index.js");

const HERMETIC_ENV = { PATH: process.env.PATH ?? "", HOME: "/tmp/vibeframe-test-home" };
const HERMETIC_CWD = "/tmp";

/** The 81 paths `vibe schema --list` printed at bf7ec34. */
const BASELINE_PATHS = [
  "generate.image",
  "generate.video",
  "generate.narration",
  "generate.sound-effect",
  "generate.music",
  "generate.motion",
  "generate.thumbnail",
  "generate.video-cancel",
  "generate.video-extend",
  "edit.silence-cut",
  "edit.caption",
  "edit.noise-reduce",
  "edit.fade",
  "edit.translate-srt",
  "edit.jump-cut",
  "edit.motion-overlay",
  "edit.grade",
  "edit.text-overlay",
  "edit.speed-ramp",
  "edit.reframe",
  "edit.image",
  "edit.interpolate",
  "edit.upscale",
  "inspect.project",
  "inspect.render",
  "inspect.media",
  "audio.transcribe",
  "audio.list-voices",
  "audio.isolate",
  "audio.clone-voice",
  "audio.dub",
  "audio.duck",
  "remix.highlights",
  "remix.auto-shorts",
  "remix.animated-caption",
  "setup",
  "init",
  "storyboard.list",
  "storyboard.get",
  "storyboard.set",
  "storyboard.move",
  "storyboard.revise",
  "storyboard.migrate",
  "storyboard.validate",
  "design.validate",
  "plan",
  "build",
  "render",
  "preview",
  "assemble",
  "status.job",
  "status.project",
  "take.list",
  "take.show",
  "take.log",
  "take.promote",
  "take.prune",
  "take.sheet",
  "take.extend",
  "take.edit",
  "doctor",
  "host.list",
  "host.setup",
  "host.doctor",
  "demo",
  "run",
  "scene.install-skill",
  "scene.compose-prompts",
  "scene.submit",
  "scene.list-styles",
  "scene.add",
  "scene.lint",
  "scene.repair",
  "detect.scenes",
  "detect.silence",
  "detect.beats",
  "context",
  "guide",
  "completion",
  "media.info",
  "media.duration",
];

const CONTRACT_PATHS = ["capability.list", "operation.execute"];

/** The durable job and local runtime commands. */
const JOB_PATHS = ["job.submit", "job.inspect", "job.list", "job.cancel", "job.retry", "job.events", "runtime.start", "runtime.status"];

interface SchemaListEntry {
  path: string;
  cost?: string;
  surface?: string;
}

function schemaList(): SchemaListEntry[] {
  const out = execFileSync(process.execPath, [CLI, "schema", "--list"], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
    env: HERMETIC_ENV,
    cwd: HERMETIC_CWD,
  });
  return JSON.parse(out) as SchemaListEntry[];
}

describe("CLI compatibility with the pre-contract command surface", () => {
  const entries = schemaList();
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));

  it("pins 81 distinct baseline paths", () => {
    expect(new Set(BASELINE_PATHS).size).toBe(81);
  });

  it("still lists every baseline command path", () => {
    expect(BASELINE_PATHS.filter((path) => !byPath.has(path))).toEqual([]);
  });

  it("lists the execution contract commands with a cost tier and a surface", () => {
    for (const path of [...BASELINE_PATHS, ...CONTRACT_PATHS]) {
      const entry = byPath.get(path);
      expect(entry, path).toBeDefined();
      expect(typeof entry?.cost, `${path} cost`).toBe("string");
      expect(typeof entry?.surface, `${path} surface`).toBe("string");
    }
    expect(byPath.get("capability.list")).toMatchObject({ cost: "free", surface: "agent" });
    expect(byPath.get("operation.execute")).toMatchObject({ cost: "high", surface: "agent" });
  });

  it("lists the job and runtime commands on the agent surface, job submit and job retry as high and the rest free", () => {
    for (const path of JOB_PATHS) {
      expect(byPath.get(path), path).toMatchObject({ cost: path === "job.submit" || path === "job.retry" ? "high" : "free", surface: "agent" });
    }
  });
});
