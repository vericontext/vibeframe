import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeProviderNetwork, jsonResponse } from "../testing/fake-provider-network.js";
import { ProviderError } from "./errors.js";
import { REDACTED_CREDENTIAL, credentialValues, providerRequest } from "./http.js";

const KEY = "sk-fake-provider-key-0123456789";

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

function leaked(error: ProviderError, secret: string): boolean {
  return JSON.stringify(error.toJSON()).includes(secret) || error.message.includes(secret) || (error.code ?? "").includes(secret);
}

describe("providerRequest strips the request's own credentials from its errors", () => {
  it("removes a bearer key the provider echoes in its error body and code", async () => {
    net.on("POST", "api.test", /\/images$/, () =>
      jsonResponse({ error: { message: `Incorrect API key provided: ${KEY}.`, code: `invalid_key_${KEY}` } }, 401),
    );

    const error = await rejection(
      providerRequest("test", "https://api.test/images", { method: "POST", headers: { Authorization: `Bearer ${KEY}` } }, { attempts: 1 }),
    );

    expect(error).toBeInstanceOf(ProviderError);
    expect(error.kind).toBe("auth");
    expect(leaked(error, KEY)).toBe(false);
    expect(error.message).toContain(`Incorrect API key provided: ${REDACTED_CREDENTIAL}.`);
    expect(error.code).toBe(`invalid_key_${REDACTED_CREDENTIAL}`);
  });

  it("removes key-named header values, key-named query parameters and their URL-encoded forms", async () => {
    const headerKey = "goog-header-key-abcdef123456";
    const queryKey = "query/key+value=0123456789";
    net.on("GET", "api.test", /\/models$/, () =>
      jsonResponse({ error: { message: `bad keys ${headerKey} and ${queryKey} (${encodeURIComponent(queryKey)})` } }, 400),
    );

    const error = await rejection(
      providerRequest(
        "test",
        `https://api.test/models?key=${encodeURIComponent(queryKey)}&page=2`,
        { headers: { "x-goog-api-key": headerKey } },
        { attempts: 1 },
      ),
    );

    for (const secret of [headerKey, queryKey, encodeURIComponent(queryKey)]) expect(leaked(error, secret), secret).toBe(false);
    expect(error.message).toContain(`bad keys ${REDACTED_CREDENTIAL} and ${REDACTED_CREDENTIAL} (${REDACTED_CREDENTIAL})`);
  });

  it("removes the key from a network failure's message", async () => {
    net.on("GET", "api.test", /\/down$/, () => {
      throw new Error(`connect refused for token ${KEY}`);
    });

    const error = await rejection(providerRequest("test", "https://api.test/down", { headers: { "xi-api-key": KEY } }, { attempts: 1 }));

    expect(error.kind).toBe("network");
    expect(leaked(error, KEY)).toBe(false);
  });

  it("leaves ordinary text, short header values and non-credential parameters alone", async () => {
    net.on("GET", "api.test", /\/jobs$/, () => jsonResponse({ error: { message: "page 2 of job abc is gone" } }, 404));

    const error = await rejection(
      providerRequest("test", "https://api.test/jobs?page=2", { headers: { "Content-Type": "application/json", "x-token-count": "2" } }, { attempts: 1 }),
    );

    expect(error.message).toContain("page 2 of job abc is gone");
  });
});

describe("credentialValues", () => {
  it("collects the authorization value with and without its scheme, key-named headers and query parameters", () => {
    const values = credentialValues("https://api.test/x?api_key=query-secret-0123&limit=10", {
      headers: { Authorization: "Key fal-id:fal-secret-0123", "X-Api-Key": "header-secret-0123", Accept: "application/json" },
    });

    expect(values).toEqual(
      expect.arrayContaining(["Key fal-id:fal-secret-0123", "fal-id:fal-secret-0123", encodeURIComponent("fal-id:fal-secret-0123"), "header-secret-0123", "query-secret-0123"]),
    );
    expect(values).not.toContain("application/json");
    expect(values).not.toContain("10");
    // Longest first, so a value that contains another is replaced whole.
    expect([...values].sort((a, b) => b.length - a.length)).toEqual(values);
  });
});
