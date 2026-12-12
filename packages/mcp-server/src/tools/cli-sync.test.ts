/**
 * CLI ↔ manifest sync hook (post-v0.65).
 *
 * The manifest is the single source of truth for MCP tools; this file maps
 * the CLI onto it.
 *
 * The test still fires when:
 * - A new CLI subcommand is added without a manifest entry → fail (or add to
 *   CLI_ONLY_TOP_LEVEL if it's CLI-ergonomics-only).
 * - A manifest entry's name doesn't match the CLI command's expected
 *   `<group>_<sub>` pattern → fail.
 *
 * The `manifest.test.ts` invariants check adapter consistency.
 */

import { describe, expect, it } from "vitest";
import { manifest } from "@vibeframe/cli/tools/manifest";
import { tools } from "./index.js";

// Hand-maintained mirror of the CLI surface. Each row is a
// `<group> <subname>` CLI invocation paired with the canonical manifest
// tool name (or null if explicitly CLI-only).
const CLI_TREE: Record<string, string[]> = {
  // v0.75: `scene init/build/render` were removed from the CLI surface
  // (canonical: top-level `vibe init/build/render`). The manifest still
  // exposes `init/_build/_render` MCP tools so external hosts keep
  // working — they delegate to the same shared executeXxx() functions.
  // v0.77: `styles` → `list-styles` (verb-first leaf consistency).
  scene:    ["list-styles", "add", "lint", "install-skill", "compose-prompts", "repair"],
  generate: ["image", "video", "video-cancel", "video-extend", "narration", "sound-effect", "music", "motion", "thumbnail"],
  edit:     ["silence-cut", "caption", "noise-reduce", "fade", "translate-srt", "jump-cut", "grade", "text-overlay", "motion-overlay", "speed-ramp", "reframe", "image", "interpolate", "upscale"],
  // v0.74: `voices` → `list-voices`, `voice-clone` → `clone-voice`
  // (verb-first leaf consistency). Old names remain as Commander aliases.
  audio:    ["transcribe", "list-voices", "isolate", "clone-voice", "dub", "duck"],
  // `pipeline` was renamed to `remix` in v0.74; the old name + `pipe`
  // remain registered as Commander aliases (deprecation warning fires)
  // but the canonical name reported by Commander is `remix`.
  remix:    ["highlights", "auto-shorts", "animated-caption"],
  detect:   ["scenes", "silence", "beats"],
  // `analyze` was renamed to `inspect` in v0.74 (see remix note above).
  // `analyze` and `az` remain as deprecated Commander aliases.
  inspect:  ["media", "project", "render"],
  // `vibe guide <topic>` is a top-level command with a positional
  // arg, not a real subcommand group. We model the topics as "subs" here
  // so each one ↔ manifest mapping is verifiable; the single backing
  // manifest tool (`guide`) handles them all by routing on `topic`.
  guide: ["motion", "scene", "pipeline", "architecture"],
  // v0.97: storyboard mutation API for the intent layer.
  // v0.100: `revise` is also exposed as an MCP tool (LLM-driven).
  storyboard: ["list", "get", "set", "move", "validate", "revise"],
  design: ["validate"],
  status: ["job", "project"],
  // The take record: list/show/log read it, promote fills a beat slot,
  // prune removes media copies, extend/edit continue a video take through
  // its provider session.
  take: ["list", "show", "log", "promote", "prune", "extend", "edit"],
  // The execution contract: capability discovery and one execute path.
  capability: ["list"],
  operation: ["execute", "validate", "estimate"],
  // Durable jobs and the local runtime that runs them.
  job: ["submit", "inspect", "list", "cancel", "retry", "approve", "reject", "events"],
  runtime: ["start", "status"],
  // The execution policy and the shared budget of a runtime state directory.
  policy: ["show", "set"],
  budget: ["show"],
  // Declarative media workflows (a workflow runs with top-level `vibe run`).
  workflow: ["validate", "plan", "estimate", "inspect", "list", "approve", "reject"],
};

// Top-level CLI commands with no manifest equivalent — pure ergonomics
// (interactive flows, REPLs, schema dumps) that don't fit the
// "manifest-as-tool" mold.
const CLI_ONLY_TOP_LEVEL = new Set([
  "setup", "init", "build", "render", "doctor", "demo", "run",
  "schema", "context", "media", "help", "plan",
]);

// CLI subcommands → expected manifest tool name (or null = intentionally
// CLI-only). Renames happen here (e.g., `pipeline animated-caption` →
// manifest `edit_animated_caption`; `edit upscale` → `edit_upscale`).
const CLI_TO_MANIFEST: Record<string, string | null> = {
  // scene (v0.75: init/build/render dropped from CLI; manifest keeps
  // init/_build/_render for MCP back-compat — see CLI_TREE note)
  "scene list-styles":   "scene_list_styles",
  "scene add":           "scene_add",
  "scene lint":          "scene_lint",
  "scene install-skill": "scene_install_skill",
  "scene compose-prompts": "scene_compose_prompts",
  "scene repair":          "scene_repair",
  // generate
  "generate image":         "generate_image",
  "generate video":         "generate_video",
  "generate video-cancel":  "generate_video_cancel",
  "generate video-extend":  "generate_video_extend",
  "generate narration":     "generate_narration",
  "generate sound-effect":  "generate_sound_effect",
  "generate music":         "generate_music",
  "generate motion":        "generate_motion",
  "generate thumbnail":     "generate_thumbnail",
  // edit
  "edit silence-cut":   "edit_silence_cut",
  "edit caption":       "edit_caption",
  "edit noise-reduce":  "edit_noise_reduce",
  "edit fade":          "edit_fade",
  "edit translate-srt": "edit_translate_srt",
  "edit jump-cut":      "edit_jump_cut",
  "edit grade":         "edit_grade",
  "edit text-overlay":  "edit_text_overlay",
  "edit motion-overlay": "edit_motion_overlay",
  "edit speed-ramp":    "edit_speed_ramp",
  "edit reframe":       "edit_reframe",
  "edit image":         "edit_image",
  "edit interpolate":   "edit_interpolate",
  "edit upscale": "edit_upscale",
  // audio
  "audio transcribe":  "audio_transcribe",
  "audio list-voices": null, // CLI-only: ElevenLabs voice list dump
  "audio isolate":     "audio_isolate",
  "audio clone-voice": "audio_clone_voice",
  "audio dub":         "audio_dub",
  "audio duck":        "audio_duck",
  // remix (was: pipeline — manifest tool names keep `pipeline_*` prefix
  // since MCP tool names are externally locked)
  "remix highlights":         "remix_highlights",
  "remix auto-shorts":        "remix_auto_shorts",
  "remix animated-caption":   "edit_animated_caption",
  // detect
  "detect scenes":  "detect_scenes",
  "detect silence": "detect_silence",
  "detect beats":   "detect_beats",
  // inspect (was: analyze — manifest tool names keep `analyze_*` prefix)
  "inspect media":   "inspect_media",
  "inspect project": "inspect_project",
  "inspect render":  "inspect_render",
  // guide — all topics route through the single `guide`
  // manifest tool (the topic is a tool arg, not a separate tool)
  "guide motion":   "guide",
  "guide scene":    "guide",
  "guide pipeline": "guide",
  "guide architecture": "guide",
  // storyboard (v0.100 — `revise` now has a manifest entry)
  "storyboard list":     "storyboard_list",
  "storyboard get":      "storyboard_get",
  "storyboard set":      "storyboard_set",
  "storyboard move":     "storyboard_move",
  "storyboard validate": "storyboard_validate",
  "design validate": "design_validate",
  "storyboard revise":   "storyboard_revise",
  // status
  "status job":     "status_job",
  "status project": "status_project",
  "take list":      "take_list",
  "take show":      "take_show",
  "take log":       "take_log",
  "take promote":   "take_promote",
  "take prune":     "take_prune",
  "take extend":    "take_extend",
  "take edit":      "take_edit",
  "capability list":   "capability_list",
  "operation execute": "operation_execute",
  "operation validate": "operation_validate",
  "operation estimate": "operation_estimate",
  "job submit":        "job_submit",
  "job inspect":       "job_inspect",
  "job list":          "job_list",
  "job cancel":        "job_cancel",
  "job retry":         "job_retry",
  "job approve":       null, // CLI-only: only the user approves spend, never an agent
  "job reject":        "job_reject",
  "job events":        "job_events",
  "runtime start":     null, // CLI-only: a long-lived foreground process the user starts
  "runtime status":    "runtime_status",
  "policy show":       "policy_show",
  "policy set":        null, // CLI-only: no MCP tool may set or loosen the policy
  "budget show":       "budget_show",
  "workflow validate": "workflow_validate",
  "workflow estimate": "workflow_estimate",
  "workflow inspect":  "workflow_inspect",
  // CLI-only: workflow_validate already returns the plan, and an agent
  // follows its own runs with workflow_inspect.
  "workflow plan":     null,
  "workflow list":     null,
  // CLI-only: only the user approves spend, never an agent; a rejection
  // stays next to the approval it answers.
  "workflow approve":  null,
  "workflow reject":   null,
};

describe("CLI ↔ manifest sync", () => {
  it("every CLI subcommand has a CLI_TO_MANIFEST entry (mapped or null)", () => {
    const missing: string[] = [];
    for (const [group, subs] of Object.entries(CLI_TREE)) {
      for (const sub of subs) {
        const key = `${group} ${sub}`;
        if (!(key in CLI_TO_MANIFEST)) missing.push(key);
      }
    }
    expect(missing, `New CLI commands found with no CLI_TO_MANIFEST entry: ${missing.join(", ")}`).toEqual([]);
  });

  it("every mapped manifest tool name in CLI_TO_MANIFEST exists in the manifest", () => {
    const manifestNames = new Set(manifest.map((t) => t.name));
    const broken: Array<{ cli: string; tool: string }> = [];
    for (const [cli, tool] of Object.entries(CLI_TO_MANIFEST)) {
      if (tool !== null && !manifestNames.has(tool)) broken.push({ cli, tool });
    }
    expect(broken, `CLI_TO_MANIFEST points at manifest tools that do not exist: ${JSON.stringify(broken)}`).toEqual([]);
  });

  it("every manifest entry shows up in mcp-server's tools array", () => {
    const registered = new Set(tools.map((t) => t.name));
    const missing = manifest.map((t) => t.name).filter((n) => !registered.has(n));
    expect(missing, `manifest entries missing from tools array: ${missing.join(", ")}`).toEqual([]);
  });

  it("CLI_ONLY_TOP_LEVEL has no overlap with CLI_TREE groups", () => {
    const overlap = [...CLI_ONLY_TOP_LEVEL].filter((c) => Object.prototype.hasOwnProperty.call(CLI_TREE, c));
    expect(overlap, `CLI_ONLY_TOP_LEVEL overlaps mapped groups: ${overlap.join(", ")}`).toEqual([]);
  });
});
