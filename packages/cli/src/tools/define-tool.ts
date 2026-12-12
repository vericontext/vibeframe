/**
 * @module define-tool
 * @description Single source of truth DSL for VibeFrame tool definitions.
 *
 * Each tool is declared once via `defineTool({...})` with a Zod schema, an
 * `execute` function, and metadata. The MCP server (`packages/mcp-server`)
 * consumes the manifest through a thin adapter.
 *
 * The CLI Commander tree (`packages/cli/src/commands/*.ts`) is intentionally
 * left hand-written. Its short flags, `--no-foo` negations, variadic args,
 * and custom validators don't fit cleanly into a metadata sidecar. The
 * Commander chains call the same `executeXxx` engine functions that the
 * manifest entries call, so the CLI stays in sync via the existing
 * `cli-sync.test.ts` invariant.
 */

import { z, type ZodTypeAny } from "zod";
import { providerFailure, type StructuredError } from "../commands/output.js";
import {
  productSurfaceForToolName,
  type ProductSurface,
} from "../commands/_shared/product-surface.js";

/** The CLI's tiers; a tool's tier is its command's (command-names.test.ts checks). */
export type { CostTier } from "../commands/_shared/cost-tier.js";
import type { CostTier } from "../commands/_shared/cost-tier.js";

export interface ExecuteContext {
  /** Resolves relative paths in tool args (`process.cwd()` for MCP and the CLI). */
  workingDirectory: string;
  /** The surface invoking the tool. Lets executes branch on JSON vs human output if needed. */
  surface: "cli" | "mcp";
  /**
   * Optional progress sink. The MCP adapter wires this to MCP
   * `notifications/progress` when the client supplied a progressToken;
   * the CLI leaves it undefined. Omitting `progress` advances an
   * internal monotonic counter; the adapter also throttles and enforces
   * monotonicity defensively.
   */
  onProgress?: (update: { progress?: number; total?: number; message?: string }) => void;
  /**
   * Optional MCP elicitation channel. Present only when the connected MCP
   * client advertises the elicitation capability; the CLI leaves
   * it undefined, so CLI behavior never changes. See adapters/mcp.ts for
   * the structural types.
   */
  elicit?: (form: {
    message: string;
    requestedSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  }) => Promise<{
    action: "accept" | "decline" | "cancel";
    content?: Record<string, string | number | boolean | string[]>;
  }>;
}

export interface ToolExecuteResult {
  success: boolean;
  /** JSON-stringifiable payload. MCP returns `JSON.stringify(data)`; Agent uses humanLines first, falls back to data. */
  data?: Record<string, unknown>;
  /** Human-readable lines for Agent REPL output. Optional — adapter falls back to JSON if absent. */
  humanLines?: readonly string[];
  error?: string;
  /**
   * The structured error (code, exit code, provider error kind, suggestion)
   * for a failed call. MCP returns it as the JSON envelope, so an agent can
   * tell a bad key from a rate limit without reading the message.
   */
  failure?: StructuredError;
}

/**
 * The tool result for a failed executor. Keeps the executor's structured
 * error, or builds one from a provider error kind, so MCP reports the same
 * code and kind the CLI exits with.
 */
export function failedTool(
  result: { error?: string; failure?: StructuredError; errorKind?: string },
  fallback: string
): ToolExecuteResult {
  const failure =
    result.failure ?? (result.errorKind ? providerFailure(result.error ?? fallback, result.errorKind) : undefined);
  return { success: false, error: failure?.error ?? result.error ?? fallback, ...(failure ? { failure } : {}) };
}

export interface ToolDefinition<S extends ZodTypeAny = ZodTypeAny> {
  /** snake_case canonical name (used by MCP `tools/list`). */
  name: string;
  /** Group this tool belongs to ("scene" | "audio" | "edit" | …). Drives skill regen + sync-counts. */
  category: string;
  /** Cost tier, as described under "Cost Awareness" in `AGENTS.md`. */
  cost: CostTier;
  /** Product-facing command classification. */
  productSurface?: ProductSurface;
  /** Preferred replacement when `productSurface` is legacy. */
  replacement?: string;
  /** Short explanation for product-surface routing. */
  note?: string;
  /**
   * Human-readable display name shown by MCP hosts, e.g. "Add Clip to
   * Timeline". Required by the Anthropic extension directory.
   */
  title: string;
  /**
   * MCP safety annotations (directory requirement: every tool declares
   * readOnlyHint or destructiveHint).
   * - `readOnly: true` — the tool never modifies files or project state.
   * - `readOnly: false` — the tool writes; `destructive` defaults to true
   *   (may overwrite/modify existing data), set false for purely additive
   *   tools; `idempotent: true` when re-running with identical args has no
   *   additional effect.
   * - `openWorld` — true when the tool calls external provider APIs; false
   *   for purely local work (ffmpeg, filesystem). Always stated explicitly
   *   because the MCP spec default is true.
   */
  annotations:
    | { readOnly: true; openWorld: boolean }
    | { readOnly: false; destructive?: boolean; idempotent?: boolean; openWorld: boolean };
  /** The MCP tool description. One paragraph. */
  description: string;
  /** Single source of truth for argument shape. Must be a `z.object({...})`. */
  schema: S;
  /** Engine fn. Receives Zod-validated args. */
  execute: (args: z.infer<S>, ctx: ExecuteContext) => Promise<ToolExecuteResult>;
}

/**
 * Type erasure helper for collecting tools into the manifest array.
 *
 * `ToolDefinition` is generic over the Zod schema type, so a heterogeneous
 * array of tools each with different schemas can't directly satisfy
 * `ToolDefinition<ZodTypeAny>[]` (Zod's generic is invariant). At the
 * manifest aggregation boundary we cast individual tools to this erased
 * shape — the adapters use `tool.schema.safeParse()` which doesn't need the
 * narrow type.
 */
export type AnyTool = ToolDefinition<ZodTypeAny>;

const NAME_PATTERN = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

function validateToolDefinition<S extends ZodTypeAny>(t: ToolDefinition<S>): void {
  if (!NAME_PATTERN.test(t.name)) {
    throw new Error(
      `Tool name "${t.name}" must be snake_case (matches /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/)`
    );
  }
  if (!t.category || !/^[a-z-]+$/.test(t.category)) {
    throw new Error(
      `Tool "${t.name}" has invalid category "${t.category}" (must be lowercase, dash-separated)`
    );
  }
  // Schema must be a ZodObject so we can derive {properties, required}. We
  // accept any ZodTypeAny in the type sig for ergonomics, then runtime-check.
  const schemaTypeName = (t.schema as { _def?: { typeName?: string } })._def?.typeName;
  if (schemaTypeName !== "ZodObject") {
    throw new Error(`Tool "${t.name}" schema must be a z.object({...}); got ${schemaTypeName}`);
  }
}

export function defineTool<S extends ZodTypeAny>(t: ToolDefinition<S>): ToolDefinition<S> {
  validateToolDefinition(t);
  const surface = productSurfaceForToolName(t.name);
  return {
    ...t,
    productSurface: t.productSurface ?? surface.surface,
    replacement: t.replacement ?? surface.replacement,
    note: t.note ?? surface.note,
  };
}
