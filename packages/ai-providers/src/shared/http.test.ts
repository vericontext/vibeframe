import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeProviderNetwork, jsonResponse } from "../testing/fake-provider-network.js";
import { ProviderError } from "./errors.js";
import { declaredOf, fetchDeclaredBytes, parseErrorBody, providerRequest, withSingleAttempt, type ProviderRequestOptions } from "./http.js";

let net: FakeProviderNetwork;

beforeEach(() => {
  net = new FakeProviderNetwork();
  net.install();
});

afterEach(() => net.uninstall());

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    return error as ProviderError;
  }
  throw new Error("expected a rejection");
}

describe("providerRequest", () => {
  it("retries rate limits and 5xx, honouring Retry-After", async () => {
    const statuses = [429, 503];
    net.on("GET", "api.test", /\/jobs$/, () => {
      const status = statuses.shift();
      return status
        ? new Response("busy", { status, headers: status === 429 ? { "retry-after": "0" } : {} })
        : jsonResponse({ ok: true });
    });

    const response = await providerRequest("test", "https://api.test/jobs", {}, { backoffMs: 1 });

    expect(await response.json()).toEqual({ ok: true });
    expect(net.requests).toHaveLength(3);
  });

  it("throws a classified error once retries are spent", async () => {
    net.on("GET", "api.test", /\/jobs$/, () => new Response("busy", { status: 503 }));

    const error = await rejection(providerRequest("test", "https://api.test/jobs", {}, { backoffMs: 1, attempts: 2 }));

    expect(error).toMatchObject({ kind: "provider", status: 503, retryable: true });
    expect(error.message).toBe("GET /jobs -> 503: busy");
    expect(net.requests).toHaveLength(2);
  });

  it("does not retry a client error, and keeps the provider's message and code", async () => {
    net.on("POST", "api.test", /\/jobs$/, () =>
      jsonResponse({ detail: [{ msg: "likenesses of real people", type: "content_policy_violation" }] }, 422)
    );

    const error = await rejection(providerRequest("test", "https://api.test/jobs?key=secret", { method: "POST" }));

    expect(error).toMatchObject({ kind: "likeness", status: 422, retryable: false });
    // The path is reported without the query string, so keys never leak into messages.
    expect(error.message).toBe("POST /jobs -> 422: likenesses of real people");
    expect(net.requests).toHaveLength(1);
  });

  it("does not retry a 429 that means the account is out of credits", async () => {
    net.on("POST", "api.test", /\/jobs$/, () => jsonResponse({ code: 1102, message: "Resource pack exhausted" }, 429));

    const error = await rejection(
      providerRequest("test", "https://api.test/jobs", { method: "POST" }, {
        backoffMs: 1,
        classify: ({ code }) => (code === "1102" ? "quota" : undefined),
      })
    );

    expect(error).toMatchObject({ kind: "quota", status: 429, code: "1102", retryable: false });
    expect(net.requests).toHaveLength(1);
  });

  it("reports a network failure as retryable", async () => {
    const error = await rejection(providerRequest("test", "https://unrouted.test/x", {}, { backoffMs: 1, attempts: 2 }));
    expect(error).toMatchObject({ kind: "network", retryable: true });
  });
});

describe("resending a POST", () => {
  const post = (options: ProviderRequestOptions = {}) =>
    rejection(providerRequest("test", "https://api.test/jobs", { method: "POST" }, { backoffMs: 1, ...options }));
  const failing = (code?: string) =>
    net.on("POST", "api.test", /\/jobs$/, () => {
      throw new TypeError("fetch failed", code ? { cause: Object.assign(new Error(code), { code }) } : undefined);
    });

  it.each([500, 502, 503, 504, 529])("sends it once on a %i, which may follow accepted work", async (status) => {
    net.on("POST", "api.test", /\/jobs$/, () => new Response("upstream", { status }));
    expect(await post()).toMatchObject({ kind: "unconfirmed", status, retryable: false });
    expect(net.requests).toHaveLength(1);
  });

  it.each(["ECONNRESET", "UND_ERR_SOCKET", undefined])("sends it once when the connection drops (%s)", async (code) => {
    failing(code);
    const error = await post();
    expect(error).toMatchObject({ kind: "unconfirmed", retryable: false });
    expect(error.message).toMatch(/may have accepted and billed/);
    expect(net.requests).toHaveLength(1);
  });

  it("reports a timeout as unconfirmed", async () => {
    net.on("POST", "api.test", /\/jobs$/, () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await post()).toMatchObject({ kind: "unconfirmed" });
    expect(net.requests).toHaveLength(1);
  });

  it("sends it again when no connection was made", async () => {
    failing("ECONNREFUSED");
    expect(await post()).toMatchObject({ kind: "network", retryable: true });
    expect(net.requests).toHaveLength(3);
  });

  it("sends it again after a 429", async () => {
    net.on("POST", "api.test", /\/jobs$/, () => new Response("slow down", { status: 429 }));
    expect(await post()).toMatchObject({ kind: "rate-limit", retryable: true });
    expect(net.requests).toHaveLength(3);
  });

  it("error-status sends it again after a 503, but not after a dropped connection", async () => {
    net.on("POST", "api.test", /\/jobs$/, () => new Response("busy", { status: 503 }));
    expect(await post({ resend: "error-status" })).toMatchObject({ kind: "provider", status: 503 });
    expect(net.requests).toHaveLength(3);

    failing("ECONNRESET");
    expect(await post({ resend: "error-status" })).toMatchObject({ kind: "unconfirmed" });
  });
});

describe("withSingleAttempt", () => {
  const dropped = () => {
    throw new Error("socket hang up");
  };

  it("makes exactly one attempt on a network error, where the default retries", async () => {
    net.on("POST", "api.test", /\/jobs$/, dropped);

    await rejection(providerRequest("test", "https://api.test/jobs", { method: "POST" }, { backoffMs: 1, attempts: 3, resend: "always" }));
    expect(net.requests).toHaveLength(3);

    const error = await rejection(
      withSingleAttempt(() => providerRequest("test", "https://api.test/jobs", { method: "POST" }, { backoffMs: 1, attempts: 3, resend: "always" }))
    );
    expect(error).toMatchObject({ kind: "network" });
    expect(net.requests).toHaveLength(4);
  });

  it("makes one attempt on a retryable status", async () => {
    net.on("POST", "api.test", /\/jobs$/, () => new Response("busy", { status: 503 }));

    const error = await rejection(withSingleAttempt(() => providerRequest("test", "https://api.test/jobs", { method: "POST" }, { backoffMs: 1, resend: "error-status" })));
    expect(error).toMatchObject({ kind: "provider", status: 503 });
    expect(net.requests).toHaveLength(1);
  });

  it("applies only inside its callback", async () => {
    let calls = 0;
    net.on("GET", "api.test", /\/jobs$/, () => (++calls === 1 ? new Response("busy", { status: 503 }) : jsonResponse({ ok: true })));

    await withSingleAttempt(async () => undefined);
    const response = await providerRequest("test", "https://api.test/jobs", {}, { backoffMs: 1 });
    expect(await response.json()).toEqual({ ok: true });
    expect(net.requests).toHaveLength(2);
  });
});

describe("fetchDeclaredBytes", () => {
  const body = Buffer.from("declared video bytes");
  const sha256 = createHash("sha256").update(body).digest();

  it("returns the bytes with the declared length and a Repr-Digest sha-256", async () => {
    net.on("GET", "cdn.test", /\/v\.mp4$/, () =>
      new Response(new Uint8Array(body), {
        headers: { "content-length": String(body.length), "repr-digest": `sha-512=:AAAA:, sha-256=:${sha256.toString("base64")}:` },
      })
    );

    const result = await fetchDeclaredBytes("test", "https://cdn.test/v.mp4");

    expect(Buffer.from(result.bytes)).toEqual(body);
    expect(result.declaredBytes).toBe(body.length);
    expect(result.declaredSha256).toBe(sha256.toString("hex"));
  });

  it("reads Content-Digest and the older Digest header", async () => {
    net.on("GET", "cdn.test", /\/a\.mp4$/, () =>
      new Response(new Uint8Array(body), { headers: { "content-digest": `sha-256=:${sha256.toString("base64")}:` } })
    );
    net.on("GET", "cdn.test", /\/b\.mp4$/, () =>
      new Response(new Uint8Array(body), { headers: { digest: `SHA-256=${sha256.toString("base64")}` } })
    );

    expect((await fetchDeclaredBytes("test", "https://cdn.test/a.mp4")).declaredSha256).toBe(sha256.toString("hex"));
    expect((await fetchDeclaredBytes("test", "https://cdn.test/b.mp4")).declaredSha256).toBe(sha256.toString("hex"));
  });

  it("declares nothing for a body without the headers or a content-encoded one", async () => {
    net.on("GET", "cdn.test", /\/plain\.mp4$/, () => new Response(new Uint8Array(body)));
    const plain = await fetchDeclaredBytes("test", "https://cdn.test/plain.mp4");
    expect(Buffer.from(plain.bytes)).toEqual(body);
    expect(plain.declaredBytes).toBeUndefined();
    expect(plain.declaredSha256).toBeUndefined();

    const encoded = declaredOf(
      new Headers({ "content-encoding": "gzip", "content-length": "5", "repr-digest": `sha-256=:${sha256.toString("base64")}:` })
    );
    expect(encoded).toEqual({});
  });

  it("returns a short body as is, for the caller to judge against the declared length", async () => {
    net.on("GET", "cdn.test", /\/short\.mp4$/, () =>
      new Response(new Uint8Array(body.subarray(0, 5)), { headers: { "content-length": String(body.length) } })
    );

    const result = await fetchDeclaredBytes("test", "https://cdn.test/short.mp4");
    expect(result.bytes.length).toBe(5);
    expect(result.declaredBytes).toBe(body.length);
  });
});

describe("parseErrorBody", () => {
  it("reads the common JSON error shapes", () => {
    expect(parseErrorBody('{"error":"bad key"}')).toEqual({ message: "bad key" });
    expect(parseErrorBody('{"error":{"message":"slow down","code":"rate_limited"}}')).toEqual({
      message: "slow down",
      code: "rate_limited",
    });
    expect(parseErrorBody('{"message":"nope","failureCode":"SAFETY.INPUT.IMAGE"}')).toEqual({
      message: "nope",
      code: "SAFETY.INPUT.IMAGE",
    });
    expect(parseErrorBody("<html>502</html>")).toEqual({ message: "<html>502</html>" });
    expect(parseErrorBody("42")).toEqual({ message: "42" });
  });

  it("reads Google's Interactions errors, which come wrapped in an array", () => {
    const body = JSON.stringify([
      {
        error: {
          code: 400,
          message: "API key not valid. Please pass a valid API key.",
          status: "INVALID_ARGUMENT",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }],
        },
      },
    ]);
    expect(parseErrorBody(body)).toEqual({ message: "API key not valid. Please pass a valid API key.", code: "400" });
  });
});
