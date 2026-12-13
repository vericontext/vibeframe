/**
 * The browser a render uses: the preflight and the Hyperframes renderer
 * must agree on it. The renderer looks only at its env vars and its cached
 * headless shells, then falls back to the exact Chrome build puppeteer
 * expects, so a machine with a system Chrome but no puppeteer download
 * (npm or pnpm that did not run install scripts) passed the preflight and
 * then failed with "Could not find Chrome (ver. ...)". The render now gets
 * the browser the preflight found.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveRenderBrowser } from "./chrome.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vibe-chrome-"));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function touch(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  chmodSync(path, 0o755);
  return path;
}

const headlessShell = (base: string, version: string) =>
  join(home, ".cache", base, "chrome-headless-shell", version, "chrome-headless-shell-mac-arm64", "chrome-headless-shell");

describe("resolveRenderBrowser", () => {
  it("prefers the browser env vars the renderer reads, then ours", () => {
    const system = touch(join(home, "system", "Google Chrome"));
    const pinned = touch(join(home, "pinned", "chrome"));
    expect(resolveRenderBrowser({ env: { HYPERFRAMES_CHROME_PATH: system }, home, systemPaths: [] })).toEqual({ path: system, source: "env" });
    expect(resolveRenderBrowser({ env: { HYPERFRAMES_BROWSER_PATH: pinned, HYPERFRAMES_CHROME_PATH: system }, home, systemPaths: [] })).toEqual({ path: pinned, source: "env" });
    // A variable naming a missing file is skipped, not trusted.
    expect(resolveRenderBrowser({ env: { CHROME_PATH: join(home, "nowhere") }, home, systemPaths: [system] })).toEqual({ path: system, source: "system" });
  });

  it("takes the newest cached headless shell, Hyperframes' own cache first", () => {
    touch(headlessShell("puppeteer", "mac_arm-147.0.7727.56"));
    const newest = touch(headlessShell("puppeteer", "mac_arm-158.0.8127.88"));
    expect(resolveRenderBrowser({ env: {}, home, systemPaths: [] })).toEqual({ path: newest, source: "headless-shell" });
    const own = touch(join(home, ".cache", "hyperframes", "chrome", "chrome-headless-shell", "mac_arm-150.0.1.2", "chrome-headless-shell-mac-arm64", "chrome-headless-shell"));
    expect(resolveRenderBrowser({ env: {}, home, systemPaths: [] })).toEqual({ path: own, source: "headless-shell" });
  });

  it("falls back to a Chrome puppeteer downloaded, then to a system Chrome", () => {
    const system = touch(join(home, "Applications", "Google Chrome"));
    expect(resolveRenderBrowser({ env: {}, home, systemPaths: [system] })).toEqual({ path: system, source: "system" });
    const downloaded = touch(join(home, ".cache", "puppeteer", "chrome", "mac_arm-158.0.8127.88", "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"));
    expect(resolveRenderBrowser({ env: {}, home, systemPaths: [system] })).toEqual({ path: downloaded, source: "puppeteer" });
  });

  it("finds nothing on a machine with no browser", () => {
    expect(resolveRenderBrowser({ env: {}, home, systemPaths: [join(home, "missing")] })).toBeUndefined();
  });
});
