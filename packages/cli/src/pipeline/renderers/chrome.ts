/**
 * @module pipeline/renderers/chrome
 *
 * The browser every Hyperframes-backed render uses (the scene renderer in
 * `commands/_shared/scene-render.ts` and the Lottie layer in
 * `commands/edit/lottie-overlay.ts`), found once here so the preflight and
 * the render agree on it.
 *
 * Left alone, the Hyperframes renderer looks only at its own env vars and
 * its cached headless shells, then asks puppeteer for the exact Chrome
 * build puppeteer was released with. A machine with a system Chrome but no
 * puppeteer download (npm or pnpm that did not run install scripts) then
 * passed the preflight and failed the render with "Could not find Chrome
 * (ver. ...)". `resolveRenderBrowser` finds a browser in the renderer's own
 * order and adds what it would not look for (our env vars, any Chrome
 * puppeteer downloaded, a system Chrome); the render passes the result to
 * the renderer as its `chromePath`.
 */

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CHROME_NOT_FOUND_REASON =
  "Chrome not found. Set HYPERFRAMES_CHROME_PATH to a Chrome or Chromium binary, or install Chrome " +
  "(macOS: brew install --cask google-chrome · Linux: apt install chromium). " +
  "Run `vibe doctor` for details.";

/**
 * Browser env vars, in the order they win: the two the Hyperframes renderer
 * reads itself, then the two VibeFrame documents.
 */
const BROWSER_ENV_VARS = ["PRODUCER_HEADLESS_SHELL_PATH", "HYPERFRAMES_BROWSER_PATH", "HYPERFRAMES_CHROME_PATH", "CHROME_PATH"] as const;

/** Well-known system installs of Chrome and Chromium. */
export const SYSTEM_CHROME_PATHS: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];

/** The binary inside one version directory of a headless shell cache, per platform. */
const HEADLESS_SHELL_BINARIES = [
  ["chrome-headless-shell-linux64", "chrome-headless-shell"],
  ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
  ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
  ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
];

/** The binary inside one version directory of puppeteer's Chrome cache, per platform. */
const PUPPETEER_CHROME_BINARIES = [
  ["chrome-linux64", "chrome"],
  ["chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
  ["chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"],
  ["chrome-win64", "chrome.exe"],
];

export interface RenderBrowser {
  path: string;
  /** Where it came from: a browser env var, a cached headless shell, puppeteer's Chrome download, or a system install. */
  source: "env" | "headless-shell" | "puppeteer" | "system";
}

export interface ResolveRenderBrowserOptions {
  env?: NodeJS.ProcessEnv;
  /** The home directory whose `.cache` holds downloaded browsers. Default: `os.homedir()`. */
  home?: string;
  /** System install paths to try last. Default: `SYSTEM_CHROME_PATHS`. */
  systemPaths?: readonly string[];
}

/** Version directory names, newest first (`mac_arm-158.0.8127.88` before `mac_arm-147.0.7727.56`). */
function newestFirst(names: string[]): string[] {
  const parts = (name: string) => (name.match(/\d+/g) ?? []).map(Number);
  return [...names].sort((a, b) => {
    const x = parts(a);
    const y = parts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const diff = (y[i] ?? 0) - (x[i] ?? 0);
      if (diff !== 0) return diff;
    }
    return 0;
  });
}

/** The newest binary in a cache of version directories, or undefined. */
function newestCached(baseDir: string, binaries: string[][]): string | undefined {
  if (!existsSync(baseDir)) return undefined;
  let versions: string[];
  try {
    versions = readdirSync(baseDir);
  } catch {
    return undefined;
  }
  for (const version of newestFirst(versions)) {
    for (const parts of binaries) {
      const binary = join(baseDir, version, ...parts);
      if (existsSync(binary)) return binary;
    }
  }
  return undefined;
}

/**
 * The browser a render uses, in this order: a browser env var naming a file
 * that exists, the newest cached headless shell (Hyperframes' own cache,
 * then puppeteer's), the newest Chrome puppeteer downloaded, then a system
 * Chrome or Chromium. Undefined when there is none.
 */
export function resolveRenderBrowser(options: ResolveRenderBrowserOptions = {}): RenderBrowser | undefined {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  for (const name of BROWSER_ENV_VARS) {
    const value = env[name];
    if (value && existsSync(value)) return { path: value, source: "env" };
  }
  const shell =
    newestCached(join(home, ".cache", "hyperframes", "chrome", "chrome-headless-shell"), HEADLESS_SHELL_BINARIES) ??
    newestCached(join(home, ".cache", "puppeteer", "chrome-headless-shell"), HEADLESS_SHELL_BINARIES);
  if (shell) return { path: shell, source: "headless-shell" };
  const downloaded = newestCached(join(home, ".cache", "puppeteer", "chrome"), PUPPETEER_CHROME_BINARIES);
  if (downloaded) return { path: downloaded, source: "puppeteer" };
  const system = (options.systemPaths ?? SYSTEM_CHROME_PATHS).find((candidate) => existsSync(candidate));
  return system ? { path: system, source: "system" } : undefined;
}

/** The path of the browser a render uses, or undefined when there is none. */
export function findChrome(): string | undefined {
  return resolveRenderBrowser()?.path;
}

/**
 * Returns `{ok: true}` when a browser is available, otherwise a structured
 * `{ok: false, reason}` with installation guidance.
 */
export async function preflightChrome(): Promise<{ ok: true } | { ok: false; reason: string }> {
  return findChrome() ? { ok: true } : { ok: false, reason: CHROME_NOT_FOUND_REASON };
}
