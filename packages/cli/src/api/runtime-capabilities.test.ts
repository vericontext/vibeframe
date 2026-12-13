/**
 * The runtime's capabilities (AC-10): `GET /v1/runtime/capabilities`
 * (bearer), `vibe runtime status --json` (its executor) and the
 * runtime_status MCP tool report the FFmpeg tools, CPU count, memory, free
 * disk, the configured local endpoints with their reachability, and the
 * effective local concurrency limit, all the same for one runtime. The
 * HTTP answer matches the route's declared response schema. A configured
 * endpoint is reported by its origin only, an unreachable one as
 * unreachable, and no token, key or endpoint credential appears in any of
 * the three outputs. With no runtime running, status detects them itself
 * with the derived limit.
 */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LOCAL_IMAGE_ENDPOINT_ENV } from "../execution/local-endpoints.js";
import { executeRuntimeStatus } from "../runtime/executors.js";
import type { LocalResources } from "../runtime/local-resources.js";
import { startApiRuntime, TEST_API_APPROVAL_TOKEN, TEST_API_TOKEN, type ApiRuntime } from "../testing/api-runtime.js";
import { buildMcpDispatcher } from "../tools/adapters/mcp.js";
import { manifest } from "../tools/manifest/index.js";
import { routes } from "./routes.js";

const PROVIDER_KEY = "sk-test-provider-key-0123456789";
const ENDPOINT_SECRET = "endpoint-pass-0123456789";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** A loopback port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

const responseSchema = routes.find((route) => route.path === "/v1/runtime/capabilities")?.responses[200].schema;
const validateResponse = new Ajv2020({ strict: true, allErrors: true }).compile(responseSchema ?? {});

/** The figures that move between two reads (free memory and disk) set aside, so two reads compare equal. */
function stable(resources: LocalResources): Record<string, unknown> {
  return { ...resources, memory: { totalBytes: resources.memory.totalBytes }, disk: { freeBytes: typeof resources.disk.freeBytes } };
}

function expectNoSecret(text: string): void {
  for (const secret of [TEST_API_TOKEN, TEST_API_APPROVAL_TOKEN, PROVIDER_KEY, ENDPOINT_SECRET, "admin"]) expect(text).not.toContain(secret);
}

describe("runtime capabilities", () => {
  it("are served over HTTP, by runtime status and by the runtime_status tool, the same and with no secret", async () => {
    const port = await closedPort();
    vi.stubEnv("OPENAI_API_KEY", PROVIDER_KEY);
    vi.stubEnv(LOCAL_IMAGE_ENDPOINT_ENV, `http://admin:${ENDPOINT_SECRET}@127.0.0.1:${port}/v1?key=${ENDPOINT_SECRET}`);
    api = await startApiRuntime({ concurrency: 3, localConcurrency: 2 });
    expect(api.runtime.localConcurrency).toEqual({ limit: 2, source: "option" });
    expect(api.runtime.engine.localConcurrency).toBe(2);

    const response = await api.request("GET", "/v1/runtime/capabilities");
    expect(response.status, response.text).toBe(200);
    expect(validateResponse(response.json)).toBe(true);
    expect(validateResponse.errors ?? []).toEqual([]);
    const http = (response.json as { capabilities: LocalResources }).capabilities;
    expect(http.localConcurrency).toEqual({ limit: 2, source: "option" });
    expect(http.localEndpoints).toEqual([{ kind: "image", source: "env", origin: `http://127.0.0.1:${port}`, valid: true, reachable: false }]);
    expect(typeof http.ffmpeg.available).toBe("boolean");
    expect(typeof http.ffprobe.available).toBe("boolean");
    expect(http.cpuCount).toBeGreaterThanOrEqual(1);
    expect(http.memory.totalBytes).toBeGreaterThan(0);
    expect("freeBytes" in http.disk).toBe(true);
    expectNoSecret(response.text);

    const unauthenticated = await api.request("GET", "/v1/runtime/capabilities", { token: null });
    expect(unauthenticated.status).toBe(401);
    expectNoSecret(unauthenticated.text);

    // `vibe runtime status --json` prints this executor's result.
    const status = await executeRuntimeStatus({ stateDir: api.stateDir });
    expect(status.running).toBe(true);
    expect(stable(status.capabilities)).toEqual(stable(http));
    expectNoSecret(JSON.stringify(status));

    vi.stubEnv("VIBEFRAME_RUNTIME_DIR", api.stateDir);
    vi.spyOn(process, "cwd").mockReturnValue(api.root);
    const tool = await buildMcpDispatcher(manifest)("runtime_status", {});
    const text = tool.content[0].text;
    const result = JSON.parse(text) as { success: boolean; running: boolean; capabilities: LocalResources };
    expect(result).toMatchObject({ success: true, running: true });
    expect(stable(result.capabilities)).toEqual(stable(http));
    expectNoSecret(text);
  });

  it("are detected by runtime status itself, with the derived limit, when no runtime is running", async () => {
    api = await startApiRuntime();
    const stateDir = api.stateDir;
    expect(api.runtime.localConcurrency.source).toBe("derived");
    const derived = api.runtime.localConcurrency.limit;
    await api.runtime.stop();

    const status = await executeRuntimeStatus({ stateDir });
    expect(status.running).toBe(false);
    expect(status.capabilities.localConcurrency).toEqual({ limit: derived, source: "derived" });
    expect(status.capabilities.cpuCount).toBeGreaterThanOrEqual(1);
    expectNoSecret(JSON.stringify(status));
  });

  it("refuses a local concurrency that is not a positive integer or is above the concurrency, before anything starts", async () => {
    await expect(startApiRuntime({ concurrency: 2, localConcurrency: 3 })).rejects.toThrow(/not be above concurrency/);
    await expect(startApiRuntime({ concurrency: 2, localConcurrency: 0 })).rejects.toThrow(/positive integer/);
  });
});
