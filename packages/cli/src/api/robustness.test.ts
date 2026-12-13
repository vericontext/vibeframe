/**
 * The execution API keeps serving through bad requests and bad clients:
 * an oversized JSON body (declared or streamed) is a structured 413, a
 * malformed one a structured 400, a handler that throws a structured 500,
 * and a client that goes away in the middle of a request body, an upload
 * or a download leaves the runtime answering the next request.
 */

import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { startApiRuntime, type ApiResponse, type ApiRuntime } from "../testing/api-runtime.js";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

async function healthy(runtime: ApiRuntime): Promise<void> {
  const response = await runtime.request("GET", "/v1/health");
  expect(response.status).toBe(200);
}

/** POST a body in chunks with no Content-Length. */
function postChunked(runtime: ApiRuntime, path: string, chunks: Buffer[]): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, runtime.url), { method: "POST", agent: false, headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/json" } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (chunk: Buffer) => parts.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(parts);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString(), json: JSON.parse(body.toString()) as Record<string, unknown> });
      });
    });
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

/** Send the headers and part of a body, then drop the connection. Resolves once the socket is gone. */
function abortMidBody(runtime: ApiRuntime, path: string, declared: number, sent: Buffer): Promise<void> {
  return new Promise((resolve) => {
    const req = httpRequest(new URL(path, runtime.url), {
      method: "POST",
      agent: false,
      headers: { Authorization: `Bearer ${runtime.token}`, "Content-Length": String(declared), "Content-Type": "application/octet-stream" },
    });
    req.on("error", () => undefined);
    req.on("close", () => resolve());
    req.write(sent, () => req.destroy());
  });
}

describe("bad request bodies", () => {
  it("answers an oversized JSON body with a structured 413 whether it declared its length or streamed it, and keeps serving", async () => {
    api = await startApiRuntime();
    const big = Buffer.alloc(1024 * 1024 + 10, 0x20);
    const declared = await api.request("POST", "/v1/jobs", { body: big, headers: { "Content-Type": "application/json" } });
    expect(declared.status).toBe(413);
    expect(declared.json).toMatchObject({ schemaVersion: "1", error: { code: "PAYLOAD_TOO_LARGE", data: { maxBytes: 1024 * 1024 } } });
    await healthy(api);

    const streamed = await postChunked(api, "/v1/operations/validate", [Buffer.alloc(600_000, 0x20), Buffer.alloc(600_000, 0x20)]);
    expect(streamed.status).toBe(413);
    expect(streamed.json).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    await healthy(api);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("answers malformed JSON, a non-object body and a missing body with a structured 400, and keeps serving", async () => {
    api = await startApiRuntime();
    for (const body of ['{"operation": "image.generate",', "[1, 2]", "42", "null"]) {
      const response = await api.request("POST", "/v1/jobs", { body, headers: { "Content-Type": "application/json" } });
      expect(response.status, body).toBe(400);
      expect(response.json, body).toMatchObject({ error: { code: "USAGE_ERROR" } });
    }
    const empty = await api.request("POST", "/v1/jobs");
    expect(empty.status).toBe(400);
    await healthy(api);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("answers a handler that throws with a structured 500 and keeps serving", async () => {
    const lines: string[] = [];
    api = await startApiRuntime({ log: (line) => lines.push(line) });
    const store = api.runtime.store;
    const counts = store.countsByState.bind(store);
    store.countsByState = () => {
      throw new Error("the counts are unavailable");
    };
    const failed = await api.request("GET", "/v1/health");
    expect(failed.status).toBe(500);
    expect(failed.json).toMatchObject({ error: { code: "RUNTIME_ERROR", retryable: false } });
    expect(lines.some((line) => line.includes("GET /v1/health failed"))).toBe(true);
    store.countsByState = counts;
    await healthy(api);
  });
});

describe("clients that go away", () => {
  it("keeps serving after a client drops mid-request body and mid-upload", async () => {
    api = await startApiRuntime();
    await abortMidBody(api, "/v1/jobs", 10_000, Buffer.from('{"operation": "image.gen'));
    await healthy(api);
    await abortMidBody(api, "/v1/artifacts", 1_000_000, randomBytes(64 * 1024));
    await healthy(api);
    expect(api.runtime.store.listJobs()).toEqual([]);
  });

  it("keeps serving after a client drops mid-download", async () => {
    api = await startApiRuntime();
    const bytes = randomBytes(8 * 1024 * 1024);
    const uploaded = await api.request("POST", "/v1/artifacts", { body: bytes });
    expect(uploaded.status).toBe(201);
    const id = (uploaded.json as { artifact: { id: string } }).artifact.id;

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(new URL(`/v1/artifacts/${id}`, api!.url), { agent: false, headers: { Authorization: `Bearer ${api!.token}` } }, (res) => {
        expect(res.statusCode).toBe(200);
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => undefined);
      req.on("close", () => resolve());
      req.end();
      req.on("timeout", () => reject(new Error("no response")));
    });
    await healthy(api);
    const whole = await api.request("GET", `/v1/artifacts/${id}`);
    expect(whole.status).toBe(200);
    expect(whole.body.equals(bytes)).toBe(true);
  });
});
