export const PRODUCT_SURFACES = ["public", "agent", "advanced", "legacy", "internal"] as const;

export type ProductSurface = (typeof PRODUCT_SURFACES)[number];

export interface ProductSurfaceMetadata {
  surface: ProductSurface;
  replacement?: string;
  note?: string;
}

const EXPLICIT_COMMAND_METADATA: Record<string, ProductSurfaceMetadata> = {
  setup: { surface: "public", note: "Initial configuration helper." },
  init: { surface: "public", note: "Storyboard-to-video cold-start entrypoint." },
  plan: { surface: "public", note: "Storyboard-to-video planning contract." },
  build: { surface: "public", note: "Primary storyboard-to-video build engine." },
  render: { surface: "public", note: "Project render entrypoint." },
  preview: { surface: "public", note: "Cheap draft pre-render check." },
  assemble: { surface: "advanced", note: "Standalone audio-mux stage; `render` does this automatically." },
  doctor: { surface: "public", note: "System and provider health check." },
  host: { surface: "public", note: "Codex, Claude, and Cursor app integration setup." },
  guide: { surface: "public", note: "Workflow chooser and first-run guidance." },
  demo: { surface: "advanced", note: "Smoke-test/demo helper, not a core workflow." },
  run: { surface: "agent", note: "Automation surface for YAML pipelines." },
  context: { surface: "agent", note: "Host-agent integration contract." },
  schema: { surface: "agent", note: "Machine-readable command discovery." },
  completion: { surface: "advanced", note: "Shell ergonomics helper." },

  "capability.list": { surface: "agent", note: "Execution contract capability discovery." },
  "operation.execute": { surface: "agent", note: "Execution contract entrypoint; returns a versioned receipt." },
  "operation.validate": { surface: "agent", note: "Execution contract and policy check without running anything." },
  "operation.estimate": { surface: "agent", note: "Catalog cost estimate and policy verdict without running anything." },
  "job.submit": { surface: "agent", note: "Durable job intake; the local runtime runs the job." },
  "job.inspect": { surface: "agent", note: "Durable job state, artifacts, and receipt; no runtime needed." },
  "job.list": { surface: "agent", note: "Durable job listing; no runtime needed." },
  "job.cancel": { surface: "agent", note: "Durable job cancellation through the runtime." },
  "job.retry": { surface: "agent", note: "Durable job retry through the runtime." },
  "job.events": { surface: "agent", note: "Durable job event log by sequence number; no runtime needed." },
  "job.approve": { surface: "agent", note: "Approve a job waiting for approval through the runtime." },
  "job.reject": { surface: "agent", note: "Reject a job waiting for approval through the runtime." },
  "policy.show": { surface: "agent", note: "The execution policy of the runtime state directory." },
  "policy.set": { surface: "agent", note: "Replace the execution policy; CLI only, no MCP tool writes it." },
  "budget.show": { surface: "agent", note: "The shared budget: limit, reserved, settled, remaining." },
  "runtime.start": { surface: "agent", note: "Foreground local runtime that runs durable jobs; --local-concurrency bounds how many local jobs run at once." },
  "runtime.status": { surface: "agent", note: "Local runtime liveness, job counts and local capabilities (FFmpeg, CPU, memory, disk, local endpoints, local concurrency)." },
  "workflow.validate": { surface: "agent", note: "Workflow file check (schema, references, cycles, artifact types, paths) without running anything." },
  "workflow.plan": { surface: "agent", note: "Workflow step dependencies and run groups without running anything." },
  "workflow.estimate": { surface: "agent", note: "Per-step catalog cost estimate and total for a workflow without running anything." },
  "workflow.inspect": { surface: "agent", note: "Workflow run state step by step, with its receipt; no runtime needed." },
  "workflow.list": { surface: "agent", note: "Workflow run listing; no runtime needed." },
  "workflow.approve": { surface: "agent", note: "Approve a workflow run waiting for approval; CLI only, no MCP tool approves." },
  "workflow.reject": { surface: "agent", note: "Reject a workflow run waiting for approval through the runtime." },

  "design.validate": { surface: "public", note: "Validate the DESIGN.md visual contract." },

  "generate.image": { surface: "public" },
  "generate.video": { surface: "public" },
  "generate.narration": { surface: "public", note: "Product-facing TTS command." },
  "generate.sound-effect": { surface: "public" },
  "generate.music": { surface: "public" },
  "generate.thumbnail": { surface: "public" },
  "generate.motion": {
    surface: "advanced",
    replacement: "vibe edit motion-overlay or vibe build --stage compose",
    note: "Standalone motion generation is a power primitive.",
  },
  "generate.video-cancel": { surface: "advanced", note: "Provider lifecycle control." },
  "generate.video-extend": { surface: "advanced", note: "Provider lifecycle control." },

  "edit.caption": { surface: "public" },
  "edit.silence-cut": { surface: "public" },
  "edit.jump-cut": { surface: "public" },
  "edit.reframe": { surface: "public" },
  "edit.upscale": { surface: "public" },
  "edit.noise-reduce": { surface: "public" },
  "edit.fade": { surface: "advanced" },
  "edit.translate-srt": { surface: "advanced" },
  "edit.motion-overlay": { surface: "advanced" },
  "edit.grade": { surface: "advanced" },
  "edit.text-overlay": { surface: "advanced" },
  "edit.speed-ramp": { surface: "advanced" },
  "edit.image": { surface: "advanced" },
  "edit.interpolate": { surface: "advanced" },
  "edit.animated-caption": {
    surface: "legacy",
    replacement: "vibe remix animated-caption",
    note: "Use the remix command for animated caption workflows.",
  },

  "inspect.project": { surface: "public" },
  "inspect.render": { surface: "public" },
  "inspect.media": { surface: "public" },

  "audio.transcribe": { surface: "public" },
  "audio.dub": { surface: "public" },
  "audio.duck": { surface: "public" },
  "audio.isolate": { surface: "advanced" },
  "audio.clone-voice": {
    surface: "advanced",
    note: "Requires explicit user consent for voice cloning.",
  },
  "audio.list-voices": { surface: "advanced", note: "Provider discovery helper." },

  "remix.highlights": { surface: "public" },
  "remix.auto-shorts": { surface: "public" },
  "remix.animated-caption": { surface: "public" },

  "storyboard.validate": { surface: "public" },
  "storyboard.revise": { surface: "public" },
  "storyboard.list": { surface: "agent" },
  "storyboard.get": { surface: "agent" },
  "storyboard.set": { surface: "agent" },
  "storyboard.move": { surface: "agent" },

  "status.job": { surface: "public" },
  "status.project": { surface: "public" },

  "scene.list-styles": { surface: "public" },
  "scene.lint": { surface: "agent" },
  "scene.repair": { surface: "agent" },
  "scene.add": { surface: "advanced" },
  "scene.install-skill": {
    surface: "internal",
    note: "Build/init installs the host-agent composition skill when needed.",
  },
  "scene.compose-prompts": {
    surface: "internal",
    note: "Agent-mode build primitive; prefer vibe build --mode agent.",
  },
};

export function isProductSurface(value: string | undefined): value is ProductSurface {
  return PRODUCT_SURFACES.includes(value as ProductSurface);
}

export function productSurfaceForCommandPath(path: string): ProductSurfaceMetadata {
  const explicit = EXPLICIT_COMMAND_METADATA[path];
  if (explicit) return explicit;
  if (path.startsWith("media.")) {
    return { surface: "advanced", note: "Script utility for media metadata." };
  }
  if (path.startsWith("detect.")) return { surface: "public" };
  return { surface: "advanced" };
}

export function commandPathFromToolName(name: string): string {
  if (["init", "plan", "build", "render", "guide"].includes(name)) return name;
  const firstUnderscore = name.indexOf("_");
  if (firstUnderscore === -1) return name;
  const group = name.slice(0, firstUnderscore);
  const leaf = name.slice(firstUnderscore + 1).replace(/_/g, "-");
  return `${group}.${leaf}`;
}

export function productSurfaceForToolName(name: string): ProductSurfaceMetadata {
  return productSurfaceForCommandPath(commandPathFromToolName(name));
}
