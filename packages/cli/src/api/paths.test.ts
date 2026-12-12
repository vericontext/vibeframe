/**
 * Path containment over the execution API. A job submission whose file
 * parameter points outside the runtime's allowed roots (and its own
 * workspace and the artifact store) is refused with a structured 403
 * PATH_NOT_ALLOWED in three ways of escaping: an absolute path outside the
 * roots, a `..` traversal out of a root, and a symlink inside a root that
 * resolves outside it. No job is created, the output target is not
 * written, and the input target is unchanged. A path inside an allowed
 * root is accepted, and so is a `cwd` inside one, while a `cwd` outside is
 * refused the same way.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Job } from "../jobs/store.js";
import { renderMockPng } from "../execution/mock-image.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

interface Dirs {
  allowed: string;
  outside: string;
  secret: string;
}

/**
 * Start a runtime whose one allowed root is `<root>/allowed`. Beside it are
 * `<root>/outside` with a file in it and, inside the root, a symlink
 * `escape` to `outside`. The directories are made before the runtime
 * starts, since it resolves its roots then.
 */
async function startWithRoots(): Promise<Dirs> {
  const roots: string[] = [];
  let dirs: Dirs | undefined;
  api = await startApiRuntime({
    prefix: "vibe-api-paths-",
    prepare: (root) => {
      const allowed = join(root, "allowed");
      const outside = join(root, "outside");
      mkdirSync(allowed);
      mkdirSync(outside);
      symlinkSync(outside, join(allowed, "escape"));
      const secret = join(outside, "secret.png");
      writeFileSync(secret, renderMockPng({ prompt: "secret", width: 8, height: 8 }));
      roots.push(allowed);
      dirs = { allowed, outside, secret };
    },
    api: { allowedRoots: roots },
  });
  return dirs!;
}

const image = (output: string, extra: Record<string, unknown> = {}) => ({
  operation: "image.generate",
  params: { provider: "mock", prompt: "a card", width: 16, height: 16, output },
  ...extra,
});

describe("path containment over HTTP", () => {
  it("refuses an output outside the roots (absolute, .. traversal, symlink escape) with 403 PATH_NOT_ALLOWED, creating no job and writing nothing", async () => {
    const { allowed, outside } = await startWithRoots();
    const server = api!;

    const escapes = [join(outside, "out.png"), join(allowed, "..", "outside", "out.png"), join(allowed, "escape", "out.png")];
    for (const output of escapes) {
      const response = await server.request("POST", "/v1/jobs", { body: image(output) });
      expect(response.status, output).toBe(403);
      expect(response.json, output).toMatchObject({ error: { code: "PATH_NOT_ALLOWED", data: { parameter: "output" } } });
    }
    await server.runtime.engine.idle();
    expect(server.runtime.store.listJobs()).toEqual([]);
    expect(readdirSync(outside).sort()).toEqual(["secret.png"]);
  });

  it("refuses an input outside the roots in the same three ways and leaves the file as it was", async () => {
    const { allowed, outside, secret } = await startWithRoots();
    const server = api!;
    const before = { bytes: readFileSync(secret), mtimeMs: statSync(secret).mtimeMs };

    const escapes = [secret, join(allowed, "..", "outside", "secret.png"), join(allowed, "escape", "secret.png")];
    for (const input of escapes) {
      const response = await server.request("POST", "/v1/jobs", { body: { operation: "media.resize", params: { input, width: 4, height: 4, output: "small.png" } } });
      expect(response.status, input).toBe(403);
      expect(response.json, input).toMatchObject({ error: { code: "PATH_NOT_ALLOWED", data: { parameter: "input" } } });
    }
    expect(server.runtime.store.listJobs()).toEqual([]);
    expect(readFileSync(secret).equals(before.bytes)).toBe(true);
    expect(statSync(secret).mtimeMs).toBe(before.mtimeMs);
    expect(readdirSync(outside).sort()).toEqual(["secret.png"]);
  });

  it("accepts an output inside an allowed root and a cwd inside one, and refuses a cwd outside", async () => {
    const { allowed, outside } = await startWithRoots();
    const server = api!;

    const inside = await server.request("POST", "/v1/jobs", { body: image(join(allowed, "cards", "card.png")) });
    expect(inside.status, inside.text).toBe(201);
    const withCwd = await server.request("POST", "/v1/jobs", { body: image("relative.png", { cwd: allowed }) });
    expect(withCwd.status, withCwd.text).toBe(201);
    expect((withCwd.json as { job: Job }).job.request.cwd).toBe(allowed);
    await server.runtime.engine.idle();
    expect(existsSync(join(allowed, "cards", "card.png"))).toBe(true);
    expect(existsSync(join(allowed, "relative.png"))).toBe(true);
    expect(server.runtime.store.listJobs().map((job) => job.state)).toEqual(["completed", "completed"]);

    for (const cwd of [outside, join(allowed, "escape"), join(allowed, "..", "outside")]) {
      const refused = await server.request("POST", "/v1/jobs", { body: image("x.png", { cwd }) });
      expect(refused.status, cwd).toBe(403);
      expect(refused.json, cwd).toMatchObject({ error: { code: "PATH_NOT_ALLOWED", data: { parameter: "cwd" } } });
    }
    expect(server.runtime.store.listJobs()).toHaveLength(2);
    expect(readdirSync(outside).sort()).toEqual(["secret.png"]);
  });
});
