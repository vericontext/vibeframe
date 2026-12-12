/**
 * The CLI's HTTP client for `--runtime-url`, and the job executors with
 * and without a runtime URL, against an in-process runtime.
 *
 * `callApi` rebuilds the runtime's structured error (a wrong token is
 * RUNTIME_UNAUTHORIZED with its exit code and suggestion), answers
 * RUNTIME_NOT_RUNNING naming the URL when nothing listens, and
 * RUNTIME_PROTOCOL_ERROR when the answer is not JSON. The executors give
 * the same result keys over a URL as through the state directory, plus
 * `runtimeUrl`; without a URL their results carry no `runtimeUrl`.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { ExitCode } from "../commands/output.js";
import {
  executeJobCancel,
  executeJobEvents,
  executeJobInspect,
  executeJobList,
  executeJobRetry,
  executeJobSubmit,
} from "../runtime/executors.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";
import { callApi } from "./client.js";

let api: ApiRuntime | undefined;
let plain: Server | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
  if (plain) await new Promise<void>((done) => plain!.close(() => done()));
  plain = undefined;
});

const mockParams = (output: string) => ({ provider: "mock", prompt: "client test", width: 16, height: 8, output });

function sorted(value: object): string[] {
  return Object.keys(value).sort();
}

describe("callApi", () => {
  it("returns the body of a served route, and rebuilds the structured error of a refusal", async () => {
    api = await startApiRuntime();
    const health = await callApi({ url: api.url, token: api.token }, "GET", "/v1/health");
    expect(health.ok && health.result).toMatchObject({ status: "ok", stateDir: api.stateDir });

    const refused = await callApi({ url: api.url, token: "wrong-token-0123456789abcdef" }, "GET", "/v1/health");
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.failure).toMatchObject({ success: false, code: "RUNTIME_UNAUTHORIZED", exitCode: ExitCode.GENERAL, retryable: false });
    expect(refused.failure.error).toBe(refused.failure.message);
    expect(refused.failure.suggestion).toBeTruthy();

    const notFound = await callApi({ url: api.url, token: api.token }, "GET", "/v1/jobs/job_nope");
    expect(notFound.ok ? "ok" : notFound.failure).toMatchObject({ code: "JOB_NOT_FOUND", exitCode: ExitCode.NOT_FOUND, data: { jobId: "job_nope" } });
  });

  it("answers RUNTIME_NOT_RUNNING naming the URL when nothing listens, and USAGE_ERROR for a URL that is not http", async () => {
    const closed = await callApi({ url: "http://127.0.0.1:1" }, "GET", "/v1/health");
    expect(closed.ok ? "ok" : closed.failure).toMatchObject({ code: "RUNTIME_NOT_RUNNING", data: { runtimeUrl: "http://127.0.0.1:1" } });
    expect(closed.ok ? "" : closed.failure.error).toContain("http://127.0.0.1:1");

    for (const url of ["not a url", "ftp://127.0.0.1:21", "http://user:pw@127.0.0.1:1"]) {
      const bad = await callApi({ url }, "GET", "/v1/health");
      expect(bad.ok ? "ok" : bad.failure.code, url).toBe("USAGE_ERROR");
    }
  });

  it("answers RUNTIME_PROTOCOL_ERROR when the answer is not JSON or an error carries no structured error", async () => {
    plain = createServer((req, res) => {
      if (req.url === "/v1/health") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html>not the runtime</html>");
        return;
      }
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ oops: true }));
    });
    await new Promise<void>((done) => plain!.listen(0, "127.0.0.1", () => done()));
    const url = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;

    const html = await callApi({ url }, "GET", "/v1/health");
    expect(html.ok ? "ok" : html.failure.code).toBe("RUNTIME_PROTOCOL_ERROR");
    const bare = await callApi({ url }, "GET", "/v1/jobs");
    expect(bare.ok ? "ok" : bare.failure.code).toBe("RUNTIME_PROTOCOL_ERROR");
    const viaExecutor = await executeJobList({ runtime: { url } });
    expect(viaExecutor.success ? "ok" : viaExecutor.failure.code).toBe("RUNTIME_PROTOCOL_ERROR");
  });
});

describe("the job executors with and without a runtime URL", () => {
  it("give the same result keys over the URL as through the state directory, plus runtimeUrl; without a URL there is none", async () => {
    api = await startApiRuntime({ concurrency: 1 });
    const runtime = { url: api.url, token: api.token };
    const local = { stateDir: api.stateDir };

    const localSubmit = await executeJobSubmit({ operation: "image.generate", params: mockParams("local.png"), cwd: api.root, via: "cli", wait: true, waitPollMs: 20, ...local });
    const remoteSubmit = await executeJobSubmit({ operation: "image.generate", params: mockParams("remote.png"), cwd: "/ignored", via: "cli", wait: true, waitPollMs: 20, runtime });
    if (!localSubmit.success || !remoteSubmit.success) throw new Error("submit failed");
    expect(localSubmit.runtimeUrl).toBeUndefined();
    expect(remoteSubmit.runtimeUrl).toBe(api.url);
    expect(remoteSubmit.stateDir).toBe(api.stateDir);
    expect(sorted({ ...remoteSubmit, runtimeUrl: undefined })).toEqual(sorted({ ...localSubmit, runtimeUrl: undefined }));
    expect(remoteSubmit.job.state).toBe("completed");
    expect(remoteSubmit.job.request.via).toBe("http");
    const id = remoteSubmit.job.id;

    const reads = [
      [await executeJobInspect({ id, ...local }), await executeJobInspect({ id, runtime })],
      [await executeJobList(local), await executeJobList({ runtime })],
      [await executeJobEvents({ id, ...local }), await executeJobEvents({ id, runtime })],
    ] as const;
    for (const [byDir, byUrl] of reads) {
      if (!byDir.success || !byUrl.success) throw new Error("read failed");
      expect(byDir.runtimeUrl).toBeUndefined();
      expect(byUrl).toMatchObject({ runtimeUrl: api.url, runtimeRunning: true, stateDir: api.stateDir });
      expect(sorted({ ...byUrl, runtimeUrl: undefined })).toEqual(sorted({ ...byDir, runtimeUrl: undefined }));
    }
    const [inspected, listed, events] = reads;
    if (!inspected[1].success || !listed[0].success || !listed[1].success || !events[0].success || !events[1].success) throw new Error("read failed");
    expect(inspected[1].job.id).toBe(id);
    expect(listed[1].jobs.map((job) => job.id)).toEqual(listed[0].jobs.map((job) => job.id));
    expect(listed[1].counts).toEqual(listed[0].counts);
    expect(events[1].events).toEqual(events[0].events);

    // The same refusal both ways: a completed job is not retryable, and cancelling it is a conflict.
    const retried = [await executeJobRetry({ id, ...local }), await executeJobRetry({ id, runtime })];
    expect(retried.map((result) => (result.success ? "ok" : result.failure.code))).toEqual(["JOB_NOT_RETRYABLE", "JOB_NOT_RETRYABLE"]);
    const cancelled = [await executeJobCancel({ id, ...local }), await executeJobCancel({ id, runtime })];
    expect(cancelled.map((result) => (result.success ? "ok" : result.failure.code))).toEqual(["JOB_ALREADY_TERMINAL", "JOB_ALREADY_TERMINAL"]);

    // A usage error is decided before anything is sent.
    const badState = await executeJobList({ state: "sleeping", runtime: { url: "http://127.0.0.1:1" } });
    expect(badState.success ? "ok" : badState.failure.code).toBe("USAGE_ERROR");
  });
});
