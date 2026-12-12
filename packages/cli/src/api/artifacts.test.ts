/**
 * Artifact transfer over the execution API: a streamed upload is stored
 * under the sha256 of its bytes and downloads as the same bytes, an upload
 * over the runtime's limit is refused with 413 whether or not it declared
 * its size (and leaves nothing in the store), and a stored upload can be
 * named as a job's input.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { artifactPath } from "../jobs/artifact-store.js";
import { artifactShaDir, artifactTempDir } from "../jobs/paths.js";
import type { Job } from "../jobs/store.js";
import { renderMockPng } from "../execution/mock-image.js";
import { startApiRuntime, type ApiResponse, type ApiRuntime } from "../testing/api-runtime.js";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Upload in several chunks with chunked transfer encoding (no Content-Length). */
function uploadChunked(runtime: ApiRuntime, chunks: Buffer[]): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      new URL("/v1/artifacts", runtime.url),
      { method: "POST", agent: false, headers: { Authorization: `Bearer ${runtime.token}`, "Content-Type": "application/octet-stream" } },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(parts);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString(), json: JSON.parse(body.toString()) as Record<string, unknown> });
        });
      },
    );
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe("artifact upload and download", () => {
  it("stores a streamed upload under the sha256 of its bytes and downloads the same bytes", async () => {
    api = await startApiRuntime();
    const chunks = [randomBytes(70_000), randomBytes(70_000), randomBytes(1_234)];
    const bytes = Buffer.concat(chunks);
    const uploaded = await uploadChunked(api, chunks);
    expect(uploaded.status, uploaded.text).toBe(201);
    const artifact = (uploaded.json as { artifact: { id: string; sha256: string; bytes: number; mimeType: string; path: string } }).artifact;
    expect(artifact).toMatchObject({ id: sha256(bytes), sha256: sha256(bytes), bytes: bytes.length, mimeType: "application/octet-stream" });
    expect(artifact.path).toBe(artifactPath(api.stateDir, sha256(bytes)));

    const download = await api.request("GET", `/v1/artifacts/${artifact.id}`);
    expect(download.status).toBe(200);
    expect(download.headers["content-length"]).toBe(String(bytes.length));
    expect(download.headers.etag).toBe(`"${artifact.id}"`);
    expect(download.body.equals(bytes)).toBe(true);
  });

  it("detects the type of an uploaded image and lets a job read it as an input", async () => {
    api = await startApiRuntime();
    const png = renderMockPng({ prompt: "upload", width: 40, height: 20, seed: 1 });
    const uploaded = await api.request("POST", "/v1/artifacts", { body: png, headers: { "Content-Type": "application/octet-stream" } });
    expect(uploaded.status).toBe(201);
    const artifact = (uploaded.json as { artifact: { sha256: string; mimeType: string; path: string } }).artifact;
    expect(artifact.mimeType).toBe("image/png");

    const submitted = await api.request("POST", "/v1/jobs", {
      body: { operation: "media.inspect", params: { input: artifact.path } },
    });
    if (submitted.status !== 201) {
      // media.inspect needs FFmpeg's ffprobe; without it the contract refuses before anything runs.
      expect(submitted.status, submitted.text).not.toBe(403);
      return;
    }
    await api.runtime.engine.idle();
    const job = api.runtime.store.getJob((submitted.json as { job: Job }).job.id)!;
    expect(job.receipt?.inputs[0]?.hash.value).toBe(artifact.sha256);
  });

  it("refuses an upload over the limit with 413 when it declares its size, and when it does not, storing nothing", async () => {
    api = await startApiRuntime({ api: { maxUploadBytes: 1_024 } });
    const declared = await api.request("POST", "/v1/artifacts", { body: randomBytes(4_096), headers: { "Content-Type": "application/octet-stream" } });
    expect(declared.status).toBe(413);
    expect((declared.json as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");

    const streamed = await uploadChunked(api, [randomBytes(800), randomBytes(800), randomBytes(800)]);
    expect(streamed.status).toBe(413);
    expect((streamed.json as { error: { code: string; data: { maxBytes: number } } }).error).toMatchObject({ code: "PAYLOAD_TOO_LARGE", data: { maxBytes: 1_024 } });

    const shaDir = artifactShaDir(api.stateDir);
    expect(existsSync(shaDir) ? readdirSync(shaDir) : []).toEqual([]);
    expect(readdirSync(artifactTempDir(api.stateDir))).toEqual([]);

    const small = await api.request("POST", "/v1/artifacts", { body: randomBytes(512), headers: { "Content-Type": "application/octet-stream" } });
    expect(small.status).toBe(201);
  });

  it("refuses an empty upload with a structured 400", async () => {
    api = await startApiRuntime();
    const empty = await api.request("POST", "/v1/artifacts", { body: Buffer.alloc(0) });
    expect(empty.status).toBe(400);
    expect((empty.json as { error: { code: string } }).error.code).toBe("USAGE_ERROR");
  });
});
