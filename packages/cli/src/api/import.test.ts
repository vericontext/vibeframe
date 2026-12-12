/**
 * `POST /v1/artifacts/import` over HTTP. A local path outside the runtime's
 * allowed roots is refused with 403 PATH_NOT_ALLOWED and nothing reaches
 * the artifact store, whether it escapes by an absolute path, a `..`
 * traversal or a symlink inside a root; with no root configured every path
 * is refused. A path inside a root is stored under the sha256 of its bytes.
 * A URL goes through the SSRF guard with the runtime's injected seams (a
 * stub resolver and a recording fake remote): a public one is stored, a
 * private one is refused with no request sent.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { artifactShaDir, artifactTempDir } from "../jobs/paths.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import type { HostResolver, RemoteRequest, RemoteRequestInput } from "./ssrf.js";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const SECRET = Buffer.from("secret bytes outside the allowed root\n");
const INSIDE = Buffer.from("bytes inside the allowed root\n".repeat(50));

/** Nothing was stored: no entry in the artifact store and nothing staged. */
function storeIsEmpty(stateDir: string): boolean {
  const entries = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
  return entries(artifactShaDir(stateDir)).length === 0 && entries(artifactTempDir(stateDir)).length === 0;
}

interface Dirs {
  allowed: string;
  outside: string;
  secret: string;
}

/** A runtime whose one allowed root is `<root>/allowed`, with `<root>/outside/secret.bin` beside it and symlinks out of the root. */
async function startWithRoots(seams: { resolveHost?: HostResolver; remoteRequest?: RemoteRequest } = {}): Promise<Dirs> {
  const roots: string[] = [];
  let dirs: Dirs | undefined;
  api = await startApiRuntime({
    prefix: "vibe-api-import-",
    prepare: (root) => {
      const allowed = join(root, "allowed");
      const outside = join(root, "outside");
      mkdirSync(join(allowed, "nested"), { recursive: true });
      mkdirSync(outside);
      const secret = join(outside, "secret.bin");
      writeFileSync(secret, SECRET);
      writeFileSync(join(allowed, "nested", "inside.bin"), INSIDE);
      symlinkSync(outside, join(allowed, "escape"));
      symlinkSync(secret, join(allowed, "link.bin"));
      roots.push(allowed);
      dirs = { allowed, outside, secret };
    },
    api: { allowedRoots: roots, ...seams },
  });
  return dirs!;
}

describe("import by local path", () => {
  it("refuses a path outside the roots (absolute, .. traversal, symlink escape) with 403 and stores nothing", async () => {
    const { allowed, secret } = await startWithRoots();
    const server = api!;

    const escapes = [
      secret,
      join(allowed, "..", "outside", "secret.bin"),
      "../outside/secret.bin",
      join(allowed, "escape", "secret.bin"),
      "escape/secret.bin",
      join(allowed, "link.bin"),
      "link.bin",
    ];
    for (const path of escapes) {
      const response = await server.request("POST", "/v1/artifacts/import", { body: { path } });
      expect(response.status, path).toBe(403);
      expect(response.json, path).toMatchObject({ error: { code: "PATH_NOT_ALLOWED", data: { parameter: "path" } } });
    }
    expect(storeIsEmpty(server.stateDir)).toBe(true);
    // The secret's hash names nothing in the store.
    expect((await server.request("GET", `/v1/artifacts/${sha256(SECRET)}`)).status).toBe(404);
  });

  it("stores a file inside a root, by absolute or root-relative path, as an upload would", async () => {
    const { allowed } = await startWithRoots();
    const server = api!;

    for (const path of [join(allowed, "nested", "inside.bin"), "nested/inside.bin", join(allowed, "nested", "..", "nested", "inside.bin")]) {
      const response = await server.request("POST", "/v1/artifacts/import", { body: { path } });
      expect(response.status, response.text).toBe(201);
      expect(response.json).toMatchObject({ artifact: { id: sha256(INSIDE), sha256: sha256(INSIDE), bytes: INSIDE.length } });
    }
    const download = await server.request("GET", `/v1/artifacts/${sha256(INSIDE)}`);
    expect(download.status).toBe(200);
    expect(download.body.equals(INSIDE)).toBe(true);
  });

  it("answers a missing file inside a root with 400, and a directory with 400", async () => {
    const { allowed } = await startWithRoots();
    const server = api!;
    expect((await server.request("POST", "/v1/artifacts/import", { body: { path: join(allowed, "missing.bin") } })).json).toMatchObject({ error: { code: "USAGE_ERROR" } });
    const directory = await server.request("POST", "/v1/artifacts/import", { body: { path: join(allowed, "nested") } });
    expect(directory.status).toBe(400);
    expect(storeIsEmpty(server.stateDir)).toBe(true);
  });

  it("refuses every path when the runtime has no allowed root", async () => {
    let file = "";
    api = await startApiRuntime({
      prefix: "vibe-api-import-noroot-",
      prepare: (root) => {
        file = join(root, "file.bin");
        writeFileSync(file, INSIDE);
      },
    });
    for (const path of [file, "file.bin"]) {
      const response = await api.request("POST", "/v1/artifacts/import", { body: { path } });
      expect(response.status, path).toBe(403);
      expect(response.json).toMatchObject({ error: { code: "PATH_NOT_ALLOWED" } });
    }
    expect(storeIsEmpty(api.stateDir)).toBe(true);
  });

  it("needs exactly one of path and url", async () => {
    await startWithRoots();
    const server = api!;
    for (const body of [{}, { path: "nested/inside.bin", url: "https://files.example/a" }, { path: 3 }, { url: "" }]) {
      const response = await server.request("POST", "/v1/artifacts/import", { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("import by URL", () => {
  const PUBLIC = "93.184.215.14";
  const REMOTE = Buffer.from("remote artifact bytes\n".repeat(40));

  function seams() {
    const attempts: RemoteRequestInput[] = [];
    const resolveHost: HostResolver = async (host) => {
      const table: Record<string, string> = { "files.example": PUBLIC, "internal.example": "10.0.0.7" };
      if (!table[host]) throw new Error(`ENOTFOUND ${host}`);
      return [{ address: table[host], family: 4 }];
    };
    const remoteRequest: RemoteRequest = async (input) => {
      attempts.push(input);
      const path = input.url.pathname;
      const reply =
        path === "/ok.bin"
          ? { status: 200, headers: { "content-length": String(REMOTE.length), "content-type": "application/octet-stream" }, body: REMOTE }
          : path === "/hop"
            ? { status: 302, headers: { location: "http://internal.example/secret" }, body: Buffer.alloc(0) }
            : { status: 500, headers: {}, body: Buffer.alloc(0) };
      return {
        status: reply.status,
        headers: reply.headers,
        body: (async function* () {
          yield reply.body;
        })(),
        discard: () => undefined,
      };
    };
    return { attempts, resolveHost, remoteRequest };
  }

  it("fetches a public URL through the injected seams and stores it under its sha256", async () => {
    const fake = seams();
    await startWithRoots(fake);
    const server = api!;

    const response = await server.request("POST", "/v1/artifacts/import", { body: { url: "https://files.example/ok.bin" } });

    expect(response.status, response.text).toBe(201);
    expect(response.json).toMatchObject({ artifact: { sha256: sha256(REMOTE), bytes: REMOTE.length } });
    expect(fake.attempts.map((a) => [a.url.href, a.address])).toEqual([["https://files.example/ok.bin", PUBLIC]]);
    const download = await server.request("GET", `/v1/artifacts/${sha256(REMOTE)}`);
    expect(download.body.equals(REMOTE)).toBe(true);
  });

  it("refuses private targets with 403 URL_NOT_ALLOWED and sends no request to them", async () => {
    const fake = seams();
    await startWithRoots(fake);
    const server = api!;

    for (const url of ["http://127.0.0.1/a", "http://localhost/a", "http://[::1]/a", "http://169.254.169.254/latest/meta-data/", "http://internal.example/a", "file:///etc/passwd"]) {
      const response = await server.request("POST", "/v1/artifacts/import", { body: { url } });
      expect(response.status, url).toBe(403);
      expect(response.json, url).toMatchObject({ error: { code: "URL_NOT_ALLOWED" } });
    }
    expect(fake.attempts).toEqual([]);

    const redirected = await server.request("POST", "/v1/artifacts/import", { body: { url: "http://files.example/hop" } });
    expect(redirected.status).toBe(403);
    expect(fake.attempts.map((a) => a.url.host)).toEqual(["files.example"]);
    expect(storeIsEmpty(server.stateDir)).toBe(true);
  });

  it("answers a remote failure with 502 REMOTE_FETCH_FAILED", async () => {
    const fake = seams();
    await startWithRoots(fake);
    const server = api!;

    const failed = await server.request("POST", "/v1/artifacts/import", { body: { url: "https://files.example/broken" } });
    expect(failed.status).toBe(502);
    expect(failed.json).toMatchObject({ error: { code: "REMOTE_FETCH_FAILED", retryable: true } });
    const unresolved = await server.request("POST", "/v1/artifacts/import", { body: { url: "https://nowhere.example/a" } });
    expect(unresolved.status).toBe(502);
    expect(storeIsEmpty(server.stateDir)).toBe(true);
  });
});
