/**
 * @file scripts/gen-models.mts
 * @description Regenerate the catalog section of docs/models.md from the model
 * catalog (`packages/ai-providers/src/catalog/catalog.ts`).
 *
 *     pnpm gen:models          # rewrite the section
 *     pnpm gen:models --check  # exit 1 if docs/models.md is stale (CI, pre-push)
 *
 * Only the text between the BEGIN/END markers is generated; the narrative
 * around it stays hand-written.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { MODEL_CATALOG } = await import("../packages/ai-providers/src/catalog/catalog.js");
const { VIDEO_MODEL_FLAG } = await import("../packages/cli/src/utils/model-lifecycle.js");
type Spec = (typeof MODEL_CATALOG)[number];

const ROOT = join(import.meta.dirname, "..");
const FILE = join(ROOT, "docs", "models.md");
const BEGIN = "<!-- BEGIN GENERATED: model catalog (pnpm gen:models) -->";
const END = "<!-- END GENERATED: model catalog -->";

const KINDS: Array<{ kind: Spec["kind"]; title: string }> = [
  { kind: "llm", title: "LLMs" },
  { kind: "image", title: "Image" },
  { kind: "video", title: "Video" },
  { kind: "speech", title: "Speech" },
  { kind: "music", title: "Music" },
  { kind: "sound-effect", title: "Sound effects" },
  { kind: "transcription", title: "Transcription" },
];

const STATUS: Record<Spec["status"], string> = {
  ga: "GA",
  preview: "Preview",
  legacy: "Legacy",
  deprecated: "Deprecated",
};

function price(m: Spec): string {
  const p = m.price;
  if (!p) return "";
  const rate = (usd: number, outputUsd?: number) =>
    outputUsd === undefined ? `$${usd} / ${p.per}` : `$${usd} in / $${outputUsd} out per 1M tokens`;
  const notes: string[] = [];
  if (p.basis) notes.push(p.basis);
  const otherSizes = Object.entries(p.bySize ?? {}).filter(([, usd]) => usd !== p.usd);
  if (otherSizes.length > 0) notes.push(otherSizes.map(([size, usd]) => `${size} $${usd}`).join(", "));
  if (p.longContext) {
    const { aboveInputTokens, usd, outputUsd } = p.longContext;
    const above = `${aboveInputTokens / 1000}K`;
    notes.push(usd === undefined ? `prompts up to ${above} tokens` : `prompts over ${above} tokens: ${rate(usd, outputUsd)}`);
  }
  if (p.until && p.then) notes.push(`until ${p.until}, then ${rate(p.then.usd, p.then.outputUsd)}`);
  return `${rate(p.usd, p.outputUsd)}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

function status(m: Spec): string {
  if (!m.shutdown) return STATUS[m.status];
  const replacement = m.replacement ? `; use ${m.replacement}` : "";
  return `${STATUS[m.status]}, shuts down ${m.shutdown}${replacement}`;
}

function render(): string {
  const out: string[] = [
    BEGIN,
    "",
    "Generated from the model catalog; edit `packages/ai-providers/src/catalog/catalog.ts`, then run `pnpm gen:models`.",
    "Prices are list prices. Commands report `costUsd` as metered usage (tokens, characters, audio seconds) times these prices, not provider billing.",
  ];
  for (const { kind, title } of KINDS) {
    const models = MODEL_CATALOG.filter((m) => m.kind === kind);
    if (models.length === 0) continue;
    out.push(
      "",
      `### ${title}`,
      "",
      "| Provider | Model | ID | Aliases | Status | Price | Notes |",
      "|---|---|---|---|---|---|---|"
    );
    for (const m of models) {
      const label = m.default ? `**${m.label}** (default)` : m.label;
      const aliases = (m.aliases ?? []).map((a) => `\`${a}\``).join(", ");
      out.push(`| ${m.provider} | ${label} | \`${m.id}\` | ${aliases} | ${status(m)} | ${price(m)} | ${m.note ?? ""} |`);
    }
  }
  out.push(...choosing(), "", END);
  return out.join("\n");
}

/**
 * Which flag picks a model, with the values each provider takes. Video
 * flags come from the CLI's own map (`VIDEO_MODEL_FLAG`); image providers
 * take `-m`. A value is a model's first alias, else its ID.
 */
function choosing(): string[] {
  const rows: string[] = [];
  const flagValue = (m: Spec) => `\`${m.aliases?.[0] ?? m.id}\`${m.default ? " (default)" : ""}`;
  const providers = (kind: Spec["kind"]) => [...new Set(MODEL_CATALOG.filter((m) => m.kind === kind).map((m) => m.provider))];
  const usable = (m: Spec) => !(m.shutdown && m.status === "deprecated" && m.shutdown < new Date().toISOString().slice(0, 10));
  for (const provider of providers("image")) {
    const models = MODEL_CATALOG.filter((m) => m.kind === "image" && m.provider === provider && usable(m));
    rows.push(`| \`vibe generate image -p ${provider}\` | \`-m\` | ${models.map(flagValue).join(", ")} |`);
  }
  for (const provider of providers("video")) {
    const models = MODEL_CATALOG.filter((m) => m.kind === "video" && m.provider === provider && usable(m));
    const option = VIDEO_MODEL_FLAG[provider];
    const flag = option ? `\`--${option.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}\`` : "none";
    const values = option ? models : models.filter((m) => m.default);
    rows.push(`| \`vibe generate video -p ${provider}\` | ${flag} | ${values.map(flagValue).join(", ")} |`);
  }
  return ["", "### Choosing a model", "", "| Command | Flag | Values |", "|---|---|---|", ...rows];
}

const current = readFileSync(FILE, "utf-8");
const start = current.indexOf(BEGIN);
const end = current.indexOf(END);
if (start === -1 || end === -1) {
  console.error(`docs/models.md is missing the generated-section markers:\n${BEGIN}\n${END}`);
  process.exit(1);
}
const next = current.slice(0, start) + render() + current.slice(end + END.length);

if (process.argv.includes("--check")) {
  if (next !== current) {
    console.error("docs/models.md catalog section is stale. Run `pnpm gen:models`.");
    process.exit(1);
  }
  console.log("docs/models.md catalog section is up to date.");
} else {
  writeFileSync(FILE, next);
  console.log(`Wrote docs/models.md catalog section (${MODEL_CATALOG.length} models).`);
}
