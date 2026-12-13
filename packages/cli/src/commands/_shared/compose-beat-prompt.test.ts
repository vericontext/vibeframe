/**
 * The compose prompt's reference shape lints clean.
 *
 * Agents copy the "Reference shape" skeleton of `vibe scene compose-prompts`
 * verbatim, so whatever it shows has to pass `vibe scene lint` (which gates
 * `vibe build --stage sync`). This test takes the skeleton out of the prompt
 * for a beat with a generated clip, drops it into a scaffolded project with
 * that clip on disk, and lints it.
 */

import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { buildUserPrompt } from "./compose-beat-prompt.js";
import { runProjectLint } from "./scene-lint.js";
import { scaffoldSceneProject } from "./scene-project.js";
import { insertClipIntoRoot } from "./scene-html-emit.js";

/** The fenced block that follows "Reference shape" in the prompt. */
function referenceShape(prompt: string): string {
  const after = prompt.slice(prompt.indexOf("Reference shape"));
  const match = /```\n([\s\S]*?)\n```/.exec(after);
  if (!match) throw new Error("prompt has no reference shape");
  return match[1];
}

describe("compose prompt reference shape", () => {
  const beat = { id: "shot", heading: "Beat shot - Shot", body: "Pip snaps the clapperboard.", cues: { duration: 5, video: "Pip snaps the clapperboard" } };
  const prompt = buildUserPrompt({ beat, storyboardGlobal: "# Film", finalDurationSec: 5 } as Parameters<typeof buildUserPrompt>[0]);
  const shape = referenceShape(prompt);

  it("shows where a generated clip goes, as a direct child of the composition root", () => {
    expect(shape).toContain('<video id="shot-video"');
    expect(shape).toContain('src="assets/video-shot.mp4"');
  });

  it("passes vibe scene lint with no errors or warnings when the clip is on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vibe-compose-shape-"));
    await scaffoldSceneProject({ dir, name: "shape", aspect: "16:9", duration: 5 });
    await mkdir(resolve(dir, "assets"), { recursive: true });
    // The lint checks the reference, not the bytes.
    await writeFile(resolve(dir, "assets/video-shot.mp4"), Buffer.alloc(16));
    const html = shape.replace("/* from DESIGN.md */", "#000000");
    await writeFile(resolve(dir, "compositions/scene-shot.html"), html, "utf-8");
    const root = insertClipIntoRoot(await readFile(resolve(dir, "index.html"), "utf-8"), { id: "shot", start: 0, duration: 5 });
    await writeFile(resolve(dir, "index.html"), root, "utf-8");

    const result = await runProjectLint({ projectDir: dir });
    const scene = result.files.find((file) => file.file === "compositions/scene-shot.html")!;
    const blocking = scene.findings.filter((finding) => finding.severity !== "info").map((finding) => `${finding.code}: ${finding.message}`);
    expect(blocking).toEqual([]);
  });
});
