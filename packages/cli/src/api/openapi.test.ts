/**
 * The committed OpenAPI document against the served routes. The served
 * list is the route table the server dispatches from (`routes`), not a
 * copy: the committed file must equal what `buildOpenApi(routes)` renders
 * (so a route change without `pnpm gen:openapi` fails here), every
 * documented method and path must be served (never a route 404 or a 405
 * with a valid token), and every route in the table must be documented.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { buildOpenApi, renderOpenApi } from "./openapi.js";
import { routes } from "./routes.js";

const FILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "api", "openapi.json");
const committedText = readFileSync(FILE, "utf-8");
const committed = JSON.parse(committedText) as { openapi: string; paths: Record<string, Record<string, unknown>>; components: { securitySchemes: Record<string, unknown> } };

const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

function documented(): string[] {
  return Object.entries(committed.paths).flatMap(([path, item]) => Object.keys(item).filter((key) => METHODS.includes(key)).map((method) => `${method.toUpperCase()} ${path}`));
}

const served = () => routes.map((route) => `${route.method} ${route.path}`);

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

describe("the committed OpenAPI document", () => {
  it("is what pnpm gen:openapi renders from the route table (run it after changing a route)", () => {
    expect(committedText).toBe(renderOpenApi(routes));
    expect(committed).toEqual(buildOpenApi(routes));
    expect(committed.openapi).toBe("3.1.0");
    expect(committed.components.securitySchemes).toMatchObject({ bearerAuth: { type: "http", scheme: "bearer" } });
  });

  it("documents every route in the table and nothing else", () => {
    expect(documented().sort()).toEqual(served().sort());
    expect(new Set(served()).size).toBe(routes.length);
  });

  it("documents only method and path pairs the server serves: none is a route 404 or a 405 with a valid token", async () => {
    api = await startApiRuntime();
    for (const entry of documented()) {
      const [method, template] = entry.split(" ");
      const path = template.replace(/\{\w+\}/g, "x".repeat(8));
      const body = method === "POST" ? (template === "/v1/artifacts" ? Buffer.from("bytes") : {}) : undefined;
      const response = await api.request(method, path, { body, headers: { Accept: "application/json" } });
      expect(response.status, entry).not.toBe(405);
      expect(response.status, entry).not.toBe(401);
      const code = (response.json as { error?: { code?: string } } | undefined)?.error?.code;
      expect(code, entry).not.toBe("ROUTE_NOT_FOUND");
    }
    const undocumented = await api.request("GET", "/v1/undocumented");
    expect(undocumented.status).toBe(404);
    expect((undocumented.json as { error: { code: string } }).error.code).toBe("ROUTE_NOT_FOUND");
  });
});
