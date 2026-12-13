/**
 * Smart provider auto-resolution
 * 1. Check user/project config.yaml defaults (if set)
 * 2. Fall back to first provider with a configured API key
 *
 * Provider candidate lists (image / video / speech) are derived from the
 * `defineProvider` registry in `@vibeframe/ai-providers/api-keys.ts` +
 * each provider's `index.ts`. Priority order, label, and envvar mapping
 * all live there now — adding a new provider is a single declaration.
 *
 * Pre-v0.68 the IMAGE_PROVIDERS / VIDEO_PROVIDERS / SPEECH_PROVIDERS
 * arrays were hardcoded here and cross-validated against four other
 * files via `scripts/sync-counts.sh` category B. v0.68 collapsed all
 * five into a single registry; the cross-validation became structural.
 */

import {
  getProviderEnvVars,
  getProvidersFor,
  type ProviderCandidate,
} from "@vibeframe/ai-providers";
import { hasApiKey } from "./api-key.js";
import type { VibeConfig } from "../config/schema.js";

export type { ProviderCandidate };

/** Cached config defaults (loaded once per process) */
let configDefaults: Record<string, string> | null = null;
let configProviderKeys: Set<string> | null = null;

export function loadProviderDefaultsFromConfig(config: VibeConfig | null | undefined): void {
  configDefaults = {};
  if (config?.defaults.imageProvider) configDefaults.image = config.defaults.imageProvider;
  if (config?.defaults.videoProvider) configDefaults.video = config.defaults.videoProvider;
  configProviderKeys = new Set(
    Object.entries(config?.providers ?? {})
      .filter(([, value]) => Boolean(value))
      .map(([key]) => key)
  );
}

/**
 * Load provider defaults from config (async, cached).
 * Call once at startup if you want config-aware resolution.
 */
export async function loadProviderDefaults(): Promise<void> {
  try {
    const { loadConfig } = await import("../config/index.js");
    const config = await loadConfig();
    loadProviderDefaultsFromConfig(config);
  } catch {
    configDefaults = null;
    configProviderKeys = null;
  }
}

function providerKeyForEnvVar(envVar: string): string | null {
  const envVars = getProviderEnvVars();
  for (const [providerKey, candidateEnvVar] of Object.entries(envVars)) {
    if (candidateEnvVar === envVar) return providerKey;
  }
  return null;
}

/** True when the resolver counts `candidate` as having a key: none needed, one in the environment, or one in config.yaml. */
export function hasCandidateKey(candidate: ProviderCandidate): boolean {
  if (candidate.envVar === null) return true;
  if (hasApiKey(candidate.envVar)) return true;
  const providerKey = providerKeyForEnvVar(candidate.envVar);
  return providerKey ? Boolean(configProviderKeys?.has(providerKey)) : false;
}

/**
 * The order `resolveProvider` tries a category's providers in: the
 * config.yaml default first (when it names one of them), then the
 * registry's priority order. Routing uses it as its default order and
 * tie-break, so there is one provider order, not two.
 */
export function defaultProviderOrder(category: "image" | "video" | "speech"): ProviderCandidate[] {
  const candidates = getProvidersFor(category);
  const preferred = configDefaults?.[category] ? candidates.find((c) => c.name === configDefaults![category]) : undefined;
  return preferred ? [preferred, ...candidates.filter((c) => c !== preferred)] : candidates;
}

/**
 * Resolve the best available provider for a given category.
 * Priority: 1) config defaults  2) first provider with API key
 */
export function resolveProvider(
  category: "image" | "video" | "speech"
): { name: string; label: string } | null {
  const found = defaultProviderOrder(category).find(hasCandidateKey);
  return found ? { name: found.name, label: found.label } : null;
}
