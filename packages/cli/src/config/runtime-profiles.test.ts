/**
 * Runtime profile resolution: a named profile becomes a `RuntimeTarget`
 * with its token read from its one source, and every refusal is a usage
 * error that names no token.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveRuntimeProfile } from "./runtime-profiles.js";
import { createDefaultConfig, type VibeConfig } from "./schema.js";

const TOKEN = "profile-token-0123456789abcdef";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-runtime-profiles-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function configWith(runtimes: unknown): VibeConfig {
  return { ...createDefaultConfig(), runtimes } as VibeConfig;
}

function resolve(name: string, runtimes: unknown, env: NodeJS.ProcessEnv = {}) {
  return resolveRuntimeProfile(name, { config: configWith(runtimes), configPath: join(dir, "config.yaml"), configDir: dir, env });
}

function tokenFile(name: string, content: string, mode: number): string {
  const file = join(dir, name);
  writeFileSync(file, content, { mode });
  chmodSync(file, mode);
  return file;
}

async function refusal(name: string, runtimes: unknown, env: NodeJS.ProcessEnv = {}) {
  const result = await resolve(name, runtimes, env);
  if (result.ok) throw new Error(`expected a refusal, got ${result.target.url}`);
  expect(result.failure.code).toBe("USAGE_ERROR");
  expect(JSON.stringify(result.failure)).not.toContain(TOKEN);
  return result.failure;
}

describe("resolveRuntimeProfile", () => {
  it("reads the token from tokenEnv at call time", async () => {
    const runtimes = { studio: { url: "http://10.0.0.5:4711", tokenEnv: "STUDIO_TOKEN" } };
    expect(await resolve("studio", runtimes, { STUDIO_TOKEN: TOKEN })).toEqual({ ok: true, target: { url: "http://10.0.0.5:4711", token: TOKEN } });
    expect(await resolve("studio", runtimes, { STUDIO_TOKEN: "another-token-0123456789" })).toEqual({
      ok: true,
      target: { url: "http://10.0.0.5:4711", token: "another-token-0123456789" },
    });
  });

  it("reads the token from an owner-only tokenFile, absolute or relative to the config directory", async () => {
    const file = tokenFile("token", `${TOKEN}\n`, 0o600);
    expect(await resolve("box", { box: { url: "http://box:4711", tokenFile: file } })).toEqual({ ok: true, target: { url: "http://box:4711", token: TOKEN } });
    expect(await resolve("box", { box: { url: "http://box:4711", tokenFile: "token" } })).toEqual({ ok: true, target: { url: "http://box:4711", token: TOKEN } });
  });

  it("gives a profile without a token source no token", async () => {
    expect(await resolve("open", { open: { url: "http://127.0.0.1:4711" } })).toEqual({ ok: true, target: { url: "http://127.0.0.1:4711" } });
  });

  it("refuses an unknown profile and names the defined ones", async () => {
    const failure = await refusal("nope", { studio: { url: "http://a:1" }, box: { url: "http://b:2" } });
    expect(failure.error).toContain('"nope"');
    expect(failure.error).toContain("studio, box");
    const none = await refusal("nope", undefined);
    expect(none.error).toContain("No runtime profiles are defined");
  });

  it("refuses both token sources, an unknown field such as an inline token, and a missing or bad url", async () => {
    const file = tokenFile("token", TOKEN, 0o600);
    expect((await refusal("both", { both: { url: "http://a:1", tokenEnv: "T", tokenFile: file } }, { T: TOKEN })).error).toContain("both tokenEnv and tokenFile");
    const inline = await refusal("inline", { inline: { url: "http://a:1", token: TOKEN } });
    expect(inline.error).toContain('unknown field "token"');
    await refusal("nourl", { nourl: { tokenEnv: "T" } }, { T: TOKEN });
    await refusal("ftp", { ftp: { url: "ftp://a:1" } });
    await refusal("creds", { creds: { url: "http://user:pass@a:1" } });
    await refusal("notaurl", { notaurl: { url: "not a url" } });
    await refusal("scalar", { scalar: "http://a:1" });
  });

  it("refuses a tokenEnv that is not set, and does not fall back to anything else", async () => {
    const failure = await refusal("studio", { studio: { url: "http://a:1", tokenEnv: "STUDIO_TOKEN" } }, { VIBEFRAME_RUNTIME_TOKEN: TOKEN });
    expect(failure.error).toContain("$STUDIO_TOKEN");
  });

  it("refuses a token file that is group or world readable, without reading it", async () => {
    for (const mode of [0o640, 0o604, 0o644]) {
      const file = tokenFile(`token-${mode.toString(8)}`, TOKEN, mode);
      const failure = await refusal("loose", { loose: { url: "http://a:1", tokenFile: file } });
      expect(failure.error).toContain("readable or writable by other users");
      expect(failure.suggestion).toContain("chmod 600");
    }
  });

  it("refuses a missing token file, a directory, and an empty one", async () => {
    await refusal("missing", { missing: { url: "http://a:1", tokenFile: join(dir, "absent") } });
    await refusal("dir", { dir: { url: "http://a:1", tokenFile: dir } });
    const empty = tokenFile("empty", "\n", 0o600);
    await refusal("empty", { empty: { url: "http://a:1", tokenFile: empty } });
  });
});
