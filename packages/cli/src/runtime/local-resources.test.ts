/**
 * Local resource detection: every field is present and typed, the derived
 * local concurrency follows its documented rule, and configured local
 * endpoints are reported by origin only, probed with one bounded request
 * (a refused or silent endpoint is unreachable within the timeout), and
 * refused unprobed when they are not on a loopback host.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDefaultConfig } from "../config/schema.js";
import { LOCAL_IMAGE_ENDPOINT_ENV, parseLocalEndpoint, probeEndpoint, readLocalEndpoints } from "../execution/local-endpoints.js";
import { deriveLocalConcurrency, detectLocalResources, resolveLocalConcurrency } from "./local-resources.js";

const GIB = 1024 ** 3;

let root: string;
const servers: Server[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vibe-local-resources-"));
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
  rmSync(root, { recursive: true, force: true });
});

/** A loopback server: `answer` replies 404 to everything, `silent` accepts and never replies. */
async function serve(mode: "answer" | "silent"): Promise<{ port: number; seen: Array<{ url: string; headers: IncomingHttpHeaders }> }> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: req.headers });
    if (mode === "answer") res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { port: (server.address() as AddressInfo).port, seen };
}

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

const derived = { limit: 1, source: "derived" as const };

describe("detectLocalResources", () => {
  it("reports the FFmpeg tools, CPU count, memory, free disk, endpoints and local concurrency", async () => {
    const resources = await detectLocalResources(join(root, "not-created-yet"), { localConcurrency: { limit: 2, source: "option" }, env: {}, config: null });
    for (const tool of [resources.ffmpeg, resources.ffprobe]) {
      expect(typeof tool.available).toBe("boolean");
      if (!tool.available) expect(tool.version).toBeNull();
      else expect(tool.version === null || typeof tool.version === "string").toBe(true);
    }
    expect(Number.isInteger(resources.cpuCount) && resources.cpuCount >= 1).toBe(true);
    expect(resources.memory.totalBytes).toBeGreaterThan(0);
    expect(resources.memory.freeBytes === null || resources.memory.freeBytes >= 0).toBe(true);
    // The state directory does not exist yet: its nearest existing parent's file system is measured.
    expect(resources.disk.freeBytes === null || resources.disk.freeBytes >= 0).toBe(true);
    expect(resources.localEndpoints).toEqual([]);
    expect(resources.localConcurrency).toEqual({ limit: 2, source: "option" });
  });

  it("reports an unreachable endpoint as unreachable within the probe timeout", async () => {
    const silent = await serve("silent");
    const refused = await closedPort();
    const started = Date.now();
    const viaEnv = await detectLocalResources(root, {
      localConcurrency: derived,
      env: { [LOCAL_IMAGE_ENDPOINT_ENV]: `http://127.0.0.1:${silent.port}/v1` },
      config: null,
      probeTimeoutMs: 200,
    });
    expect(viaEnv.localEndpoints).toEqual([{ kind: "image", source: "env", origin: `http://127.0.0.1:${silent.port}`, valid: true, reachable: false }]);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(silent.seen).toHaveLength(1);

    const viaConfig = await detectLocalResources(root, {
      localConcurrency: derived,
      env: {},
      config: { ...createDefaultConfig(), localEndpoints: { image: `http://localhost:${refused}` } },
      probeTimeoutMs: 200,
    });
    expect(viaConfig.localEndpoints).toEqual([{ kind: "image", source: "config", origin: `http://localhost:${refused}`, valid: true, reachable: false }]);
  });

  it("reports an endpoint that answers as reachable, by origin only, with no credentials, path or query anywhere", async () => {
    const up = await serve("answer");
    const configured = `http://admin:s3cret-pass@127.0.0.1:${up.port}/v1/images?api_key=k3y-in-query#frag`;
    const resources = await detectLocalResources(root, { localConcurrency: derived, env: { [LOCAL_IMAGE_ENDPOINT_ENV]: configured }, config: null, probeTimeoutMs: 2_000 });
    expect(resources.localEndpoints).toEqual([{ kind: "image", source: "env", origin: `http://127.0.0.1:${up.port}`, valid: true, reachable: true }]);
    const text = JSON.stringify(resources);
    for (const secret of ["admin", "s3cret-pass", "k3y-in-query", "/v1/images", "frag"]) expect(text).not.toContain(secret);
    // The probe itself sends neither the credentials nor the query.
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0].url).toBe("/v1/images");
    expect(up.seen[0].headers.authorization).toBeUndefined();
  });

  it("rejects a non-loopback endpoint as invalid and never probes it", async () => {
    const resources = await detectLocalResources(root, {
      localConcurrency: derived,
      env: { [LOCAL_IMAGE_ENDPOINT_ENV]: "http://user:pw@10.0.0.5:8080/v1?token=abc" },
      config: null,
      probeTimeoutMs: 100,
    });
    expect(resources.localEndpoints).toHaveLength(1);
    const [endpoint] = resources.localEndpoints;
    expect(endpoint).toMatchObject({ kind: "image", source: "env", origin: "http://10.0.0.5:8080", valid: false, reachable: false });
    expect(endpoint.problem).toContain("loopback");
    expect(JSON.stringify(endpoint)).not.toMatch(/pw|token=abc|\/v1/);
  });
});

describe("local endpoint configuration", () => {
  it("accepts only http(s) URLs on loopback hosts, and the environment wins over the config", async () => {
    expect(parseLocalEndpoint("image", "env", "http://[::1]:7860/")).toMatchObject({ valid: true, origin: "http://[::1]:7860" });
    expect(parseLocalEndpoint("image", "env", "https://localhost/sdapi")).toMatchObject({ valid: true, origin: "https://localhost", url: "https://localhost/sdapi" });
    expect(parseLocalEndpoint("image", "env", "ftp://127.0.0.1/")).toMatchObject({ valid: false, origin: null, url: null });
    expect(parseLocalEndpoint("image", "config", "not a url")).toMatchObject({ valid: false, origin: null, url: null });
    expect(parseLocalEndpoint("image", "env", "http://example.com:7860")).toMatchObject({ valid: false, origin: "http://example.com:7860", url: null });

    const config = { ...createDefaultConfig(), localEndpoints: { image: "http://127.0.0.1:9000" } };
    expect(await readLocalEndpoints({ env: { [LOCAL_IMAGE_ENDPOINT_ENV]: "http://127.0.0.1:9001" }, config })).toMatchObject([{ source: "env", origin: "http://127.0.0.1:9001" }]);
    expect(await readLocalEndpoints({ env: {}, config })).toMatchObject([{ source: "config", origin: "http://127.0.0.1:9000" }]);
    expect(await readLocalEndpoints({ env: {}, config: { ...createDefaultConfig(), localEndpoints: { image: 42 as unknown as string } } })).toMatchObject([{ source: "config", valid: false }]);
    expect(await readLocalEndpoints({ env: {}, config: null })).toEqual([]);
  });

  it("never throws from a probe of a malformed URL", async () => {
    expect(await probeEndpoint("not a url", 100)).toBe(false);
    expect(await probeEndpoint("file:///etc/hosts", 100)).toBe(false);
  });
});

describe("deriveLocalConcurrency", () => {
  it.each([
    // cpus, memory GiB, concurrency, expected
    [16, 64, 4, 4],
    [16, 64, 16, 8],
    [8, 64, 8, 4],
    [8, 4, 8, 2],
    [4, 16, 4, 2],
    [2, 7, 4, 1],
    [1, 1, 4, 1],
    [3, 3, 1, 1],
    [32, 1.5, 8, 1],
  ])("%d CPUs, %d GiB, concurrency %d: %d", (cpus, gib, concurrency, expected) => {
    expect(deriveLocalConcurrency(cpus, gib * GIB, concurrency)).toBe(expected);
  });

  it("takes an option as given within concurrency, and refuses one that is not a positive integer or is above it", () => {
    expect(resolveLocalConcurrency(4, 2)).toEqual({ limit: 2, source: "option" });
    expect(resolveLocalConcurrency(4, 4)).toEqual({ limit: 4, source: "option" });
    const fromMachine = resolveLocalConcurrency(4);
    expect(fromMachine.source).toBe("derived");
    expect(fromMachine.limit >= 1 && fromMachine.limit <= 4).toBe(true);
    expect(() => resolveLocalConcurrency(4, 5)).toThrow(/not be above concurrency/);
    expect(() => resolveLocalConcurrency(4, 0)).toThrow(/positive integer/);
    expect(() => resolveLocalConcurrency(4, 1.5)).toThrow(/positive integer/);
  });
});
