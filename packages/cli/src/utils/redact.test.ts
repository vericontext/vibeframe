import { describe, expect, it } from "vitest";

import { PROVIDER_ENV_VARS } from "../config/index.js";
import { REDACTED, collectSecrets, createRedactor } from "./redact.js";

const KEY = "sk-fake/key+with=odd\"chars-0123";

describe("createRedactor", () => {
  it("replaces a secret in its raw, JSON-escaped, URL-encoded and base64 forms", () => {
    const redact = createRedactor(() => [KEY]);
    const text = [
      `raw ${KEY}`,
      `json ${JSON.stringify({ key: KEY })}`,
      `url ?key=${encodeURIComponent(KEY)}`,
      `b64 ${Buffer.from(KEY).toString("base64")}`,
      `b64url ${Buffer.from(KEY).toString("base64url")}`,
    ].join("\n");

    const out = redact(text);

    expect(out).not.toContain(KEY);
    expect(out).not.toContain(JSON.stringify(KEY).slice(1, -1));
    expect(out).not.toContain(encodeURIComponent(KEY));
    expect(out).not.toContain(Buffer.from(KEY).toString("base64"));
    expect(out.split(REDACTED)).toHaveLength(6);
    // A JSON body stays valid JSON.
    expect(JSON.parse(redact(JSON.stringify({ key: KEY, other: 1 })))).toEqual({ key: REDACTED, other: 1 });
  });

  it("leaves values shorter than 8 characters and ordinary text alone", () => {
    const redact = createRedactor(() => ["short", ""]);
    expect(redact("a short note")).toBe("a short note");
  });

  it("asks for the secrets on every call, so one added later is covered", () => {
    const secrets: string[] = [];
    const redact = createRedactor(() => secrets);
    expect(redact("token-added-later-0123")).toBe("token-added-later-0123");
    secrets.push("token-added-later-0123");
    expect(redact("token-added-later-0123")).toBe(REDACTED);
  });
});

describe("collectSecrets", () => {
  it("gathers every provider key variable the registry declares, and the tokens passed in", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", UNRELATED_VALUE: "not-a-secret-value" };
    const names = Object.values(PROVIDER_ENV_VARS);
    names.forEach((name, i) => {
      env[name] = `value-of-${name}-${i}`;
    });

    const secrets = collectSecrets(["api-token-0123456789", null, undefined], env);

    for (const name of names) expect(secrets).toContain(env[name]);
    expect(secrets).toContain("api-token-0123456789");
    expect(secrets).not.toContain("not-a-secret-value");
    expect(secrets).not.toContain("/usr/bin");
  });
});
