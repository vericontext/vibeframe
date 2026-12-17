/**
 * Configuration schema for VibeFrame CLI
 * Stored at ~/.vibeframe/config.yaml by default.
 */

export interface VibeConfig {
  /** Config file version */
  version: string;

  /** API keys for various providers */
  providers: {
    anthropic?: string;
    openai?: string;
    google?: string;
    elevenlabs?: string;
    runway?: string;
    kling?: string;
    fal?: string;
    imgbb?: string;
    replicate?: string;
    xai?: string;
    imagineart?: string;
  };

  /** Default settings for new projects */
  defaults: {
    aspectRatio: "16:9" | "9:16" | "1:1" | "4:5";
    exportQuality: "draft" | "standard" | "high" | "ultra";
    /** Default provider for image generation */
    imageProvider?: "gemini" | "openai" | "grok" | "imagineart";
    /** Default provider for video generation */
    videoProvider?: "seedance" | "grok" | "kling" | "runway" | "omni" | "imagineart";
    /** Default provider for storyboard analysis */
    storyboardProvider?: "claude" | "openai" | "gemini";
    /** Default voice for TTS */
    voice?: string;
  };

  /** Temporary upload host for providers that require HTTPS image URLs */
  upload: {
    provider: "imgbb" | "s3";
    ttlSeconds: number;
    s3?: {
      bucket?: string;
      region?: string;
      prefix?: string;
      endpoint?: string;
      publicBaseUrl?: string;
    };
  };

  /**
   * Named remote runtimes for `vibe job --runtime-profile <name>`, read
   * from the user config only. Each names a runtime's API URL and where
   * its token is, never the token itself.
   */
  runtimes?: Record<string, RuntimeProfile>;

  /**
   * Local generation endpoints on this machine, read from the user config
   * only (`execution/local-endpoints.ts`): http(s) URLs on a loopback host.
   * `VIBEFRAME_LOCAL_IMAGE_ENDPOINT` wins over `image`.
   */
  localEndpoints?: {
    image?: string;
  };
}

/**
 * A runtime reached over HTTP: its API base URL (its `apiUrl`) and at most
 * one token source, an environment variable (`tokenEnv`) or an owner-only
 * file (`tokenFile`, `~/` and paths relative to the config directory
 * allowed). The token is read when a command runs and sent only to `url`.
 */
export interface RuntimeProfile {
  url: string;
  tokenEnv?: string;
  tokenFile?: string;
}

/**
 * Environment variable mappings, derived from the provider registry.
 * Pre-v0.68 this was a hardcoded record cross-validated against four
 * other files via `scripts/sync-counts.sh`. Now it auto-derives from
 * `@vibeframe/ai-providers` `defineApiKey` declarations — adding a new
 * apiKey is a single line in `api-keys.ts`.
 */
import { getProviderEnvAliases, getProviderEnvVars } from "@vibeframe/ai-providers";

export const PROVIDER_ENV_VARS: Record<string, string> = getProviderEnvVars();
export const PROVIDER_ENV_ALIASES: Record<string, readonly string[]> = getProviderEnvAliases();

/** Default configuration */
export function createDefaultConfig(): VibeConfig {
  return {
    version: "1.0.0",
    providers: {},
    defaults: {
      aspectRatio: "16:9",
      exportQuality: "standard",
    },
    upload: {
      provider: "imgbb",
      ttlSeconds: 3600,
      s3: {
        prefix: "vibeframe/tmp",
      },
    },
  };
}
