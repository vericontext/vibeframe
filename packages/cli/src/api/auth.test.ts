/**
 * Authentication and bind safety of the execution API.
 *
 * Every method and path in the committed OpenAPI document answers a
 * request with no token and one with a wrong token with a structured 401,
 * and neither changes the job journal by a byte; the valid token is
 * served. The API binds a loopback address by default. A non-loopback
 * host without authentication is refused with API_BIND_UNSAFE before the
 * runtime takes its lock or binds anything. The generated token file is
 * owner-only and reused across restarts, and VIBEFRAME_API_TOKEN wins
 * over it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { apiTokenPath, journalPath, lockPath } from "../jobs/paths.js";
import { startRuntime } from "../runtime/runtime.js";
import { send, startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { API_TOKEN_ENV, ApiConfigError, isLoopbackHost } from "./config.js";

const OPENAPI = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "api", "openapi.json"), "utf-8"),
) as { paths: Record<string, Record<string, unknown>> };

/** Every documented method and path, with its path parameters filled in. */
const DOCUMENTED = Object.entries(OPENAPI.paths).flatMap(([path, methods]) =>
  Object.keys(methods).map((method) => ({ method: method.toUpperCase(), path: path.replace(/\{\w+\}/g, "x".repeat(8)) })),
);

let api: ApiRuntime | undefined;
const scratch: string[] = [];
const savedEnv = { ...process.env };

afterEach(async () => {
  await api?.stop();
  api = undefined;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

function tempRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-api-auth-")));
  scratch.push(root);
  return root;
}

describe("bearer authentication on every documented route", () => {
  it("answers no token and a wrong token with a structured 401 on every route and leaves the journal byte-identical", async () => {
    api = await startApiRuntime();
    expect(DOCUMENTED.length).toBeGreaterThanOrEqual(20);
    const journal = journalPath(api.stateDir);
    const before = readFileSync(journal);
    for (const { method, path } of DOCUMENTED) {
      const body = method === "POST" ? (path === "/v1/artifacts" ? Buffer.from("bytes") : { operation: "image.generate", params: {} }) : undefined;
      for (const token of [null, "wrong-token-0123456789abcdef", `${api.token}x`]) {
        const response = await api.request(method, path, { token, body });
        expect(response.status, `${method} ${path} with ${token === null ? "no token" : "a wrong token"}`).toBe(401);
        expect(response.headers["www-authenticate"]).toMatch(/^Bearer/);
        expect(response.json).toMatchObject({ schemaVersion: "1", error: { code: "RUNTIME_UNAUTHORIZED", retryable: false } });
        expect(response.text).not.toContain(api.token);
      }
    }
    // An unknown path without a token learns nothing either.
    expect((await api.request("GET", "/v1/no-such-route", { token: null })).status).toBe(401);
    expect(readFileSync(journal).equals(before)).toBe(true);
    expect(api.runtime.store.listJobs()).toEqual([]);

    const ok = await api.request("GET", "/v1/health");
    expect(ok.status).toBe(200);
    const lowercase = await send(api.url, "GET", "/v1/health", { headers: { Authorization: `bearer ${api.token}` } });
    expect(lowercase.status).toBe(200);
  });
});

describe("bind safety", () => {
  it("binds a loopback address by default", async () => {
    api = await startApiRuntime();
    expect(api.runtime.api.host).toBe("127.0.0.1");
    expect(isLoopbackHost(api.runtime.api.host)).toBe(true);
    expect(api.runtime.api.url).toBe(`http://127.0.0.1:${api.runtime.api.port}`);
  });

  it("refuses a non-loopback host without authentication before taking the lock or binding anything", async () => {
    const stateDir = join(tempRoot(), "state");
    for (const host of ["0.0.0.0", "192.168.1.10", "::", "example.com"]) {
      const started = startRuntime({ stateDir, api: { host, auth: false } });
      await expect(started).rejects.toBeInstanceOf(ApiConfigError);
      await started.catch((error: ApiConfigError) => {
        expect(error.failure).toMatchObject({ code: "API_BIND_UNSAFE", exitCode: 2, data: { host, auth: false } });
      });
    }
    expect(existsSync(lockPath(stateDir))).toBe(false);
  });

  it("serves a loopback host without authentication when asked", async () => {
    api = await startApiRuntime({ api: { auth: false, host: "127.0.0.1" } });
    expect(api.runtime.api.token).toBeNull();
    expect((await api.request("GET", "/v1/health", { token: null })).status).toBe(200);
  });

  it("tells loopback hosts from others", () => {
    for (const host of ["127.0.0.1", "127.8.9.10", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]) expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ["0.0.0.0", "::", "10.0.0.1", "128.0.0.1", "localhost.example.com", "::ffff:10.0.0.1"]) expect(isLoopbackHost(host), host).toBe(false);
  });
});

describe("the API token", () => {
  it("generates an owner-only token file in the state directory and reuses it after a restart", async () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const first = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    const token = first.api.token;
    await first.stop();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(first.api.tokenFile).toBe(apiTokenPath(stateDir));
    expect(statSync(apiTokenPath(stateDir)).mode & 0o777).toBe(0o600);
    expect(readFileSync(apiTokenPath(stateDir), "utf-8").trim()).toBe(token);

    const second = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    try {
      expect(second.api.token).toBe(token);
      expect((await send(second.api.url, "GET", "/v1/health", { token })).status).toBe(200);
    } finally {
      await second.stop();
    }
  });

  it("takes the token from VIBEFRAME_API_TOKEN over the token file", async () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    process.env[API_TOKEN_ENV] = "env-token-0123456789abcdef";
    const runtime = await startRuntime({ stateDir, pollIntervalMs: 60_000 });
    try {
      expect(runtime.api).toMatchObject({ token: "env-token-0123456789abcdef", tokenFile: null });
      expect(existsSync(apiTokenPath(stateDir))).toBe(false);
      expect((await send(runtime.api.url, "GET", "/v1/health", { token: "env-token-0123456789abcdef" })).status).toBe(200);
    } finally {
      await runtime.stop();
    }
  });

  it("refuses a token file other users can read, releasing the lock", async () => {
    const root = tempRoot();
    const stateDir = join(root, "state");
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, "shared-token-0123456789abcdef\n", { mode: 0o644 });
    await expect(startRuntime({ stateDir, api: { tokenFile } })).rejects.toBeInstanceOf(ApiConfigError);
    expect(existsSync(lockPath(stateDir))).toBe(false);
  });
});
