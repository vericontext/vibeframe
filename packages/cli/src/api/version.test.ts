/**
 * Schema versioning of the execution API. A request that states a schema
 * version other than the contract's, in the `VibeFrame-Schema-Version`
 * header or in the body's `schemaVersion`, is refused with a structured
 * 400 SCHEMA_VERSION_UNSUPPORTED naming the requested and the supported
 * versions, and nothing is run or stored. A request stating the supported
 * version, or none, is served, and every response states the version.
 */

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { journalPath } from "../jobs/paths.js";
import { startApiRuntime, type ApiRuntime } from "../testing/api-runtime.js";

let api: ApiRuntime | undefined;

afterEach(async () => {
  await api?.stop();
  api = undefined;
});

const JOB = { operation: "image.generate", params: { provider: "mock", prompt: "a card", width: 16, height: 16, output: "card.png" } };

describe("schema version negotiation", () => {
  it("refuses an unsupported version in the header and in the body with SCHEMA_VERSION_UNSUPPORTED, storing nothing", async () => {
    api = await startApiRuntime();
    const before = readFileSync(journalPath(api.stateDir));

    const inHeader = await api.request("POST", "/v1/jobs", { body: JOB, headers: { "VibeFrame-Schema-Version": "2" } });
    expect(inHeader.status).toBe(400);
    expect(inHeader.headers["vibeframe-schema-version"]).toBe("1");
    expect(inHeader.json).toMatchObject({
      schemaVersion: "1",
      error: { code: "SCHEMA_VERSION_UNSUPPORTED", exitCode: 2, retryable: false, data: { requested: "2", supported: ["1"] } },
    });
    expect((inHeader.json as { error: { message: string } }).error.message).toContain("2");

    const inBody = await api.request("POST", "/v1/jobs", { body: { ...JOB, schemaVersion: "0" } });
    expect(inBody.status).toBe(400);
    expect(inBody.json).toMatchObject({ error: { code: "SCHEMA_VERSION_UNSUPPORTED", data: { requested: "0", supported: ["1"] } } });

    const onRead = await api.request("GET", "/v1/capabilities", { headers: { "VibeFrame-Schema-Version": "99" } });
    expect(onRead.status).toBe(400);
    expect(onRead.json).toMatchObject({ error: { code: "SCHEMA_VERSION_UNSUPPORTED", data: { requested: "99" } } });

    const numeric = await api.request("POST", "/v1/operations/validate", { body: { ...JOB, schemaVersion: 1 } });
    expect(numeric.status).toBe(400);
    expect(numeric.json).toMatchObject({ error: { code: "SCHEMA_VERSION_UNSUPPORTED", data: { requested: "1", supported: ["1"] } } });

    await api.runtime.engine.idle();
    expect(api.runtime.store.listJobs()).toEqual([]);
    expect(readFileSync(journalPath(api.stateDir)).equals(before)).toBe(true);
  });

  it("serves a request stating the supported version and one stating none, each response stating the version", async () => {
    api = await startApiRuntime();
    const stated = await api.request("POST", "/v1/jobs", { body: { ...JOB, schemaVersion: "1" }, headers: { "VibeFrame-Schema-Version": "1" } });
    expect(stated.status, stated.text).toBe(201);
    expect(stated.headers["vibeframe-schema-version"]).toBe("1");
    expect(stated.json).toMatchObject({ schemaVersion: "1", replay: false });

    const unstated = await api.request("POST", "/v1/jobs", { body: { ...JOB, params: { ...JOB.params, output: "other.png" } } });
    expect(unstated.status, unstated.text).toBe(201);
    expect(unstated.headers["vibeframe-schema-version"]).toBe("1");
    expect(unstated.json).toMatchObject({ schemaVersion: "1" });

    const read = await api.request("GET", "/v1/health");
    expect(read.headers["vibeframe-schema-version"]).toBe("1");
    expect(read.json).toMatchObject({ schemaVersion: "1" });
    await api.runtime.engine.idle();
    expect(api.runtime.store.listJobs()).toHaveLength(2);
  });
});
