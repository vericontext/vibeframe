/**
 * Secret redaction: the backstop that keeps provider keys and runtime
 * tokens out of what the runtime writes to its log and its HTTP clients.
 *
 * The primary defense sits at the source (`providerRequest` strips a
 * request's own credentials from every provider error), so job errors,
 * events and receipts never hold a key. This is the second line: every log
 * line, JSON response body, SSE frame and response header value passes
 * through a redactor that replaces each known secret, in its raw,
 * JSON-escaped, URL-encoded and base64 forms, with `[REDACTED]`. It is
 * never applied to artifact bytes.
 */

import { PROVIDER_ENV_ALIASES, PROVIDER_ENV_VARS } from "../config/index.js";

export const REDACTED = "[REDACTED]";
/** Shorter values are not redacted: replacing them would mangle ordinary text. */
export const MIN_SECRET_LENGTH = 8;

/** Replace every known secret in a text with `[REDACTED]`. */
export type Redactor = (text: string) => string;

/** The forms a secret can take in text the runtime writes, longest first. */
function formsOf(secret: string): string[] {
  const forms = new Set<string>([
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    Buffer.from(secret, "utf-8").toString("base64"),
    Buffer.from(secret, "utf-8").toString("base64url"),
  ]);
  return [...forms];
}

/**
 * A redactor over the secrets `getSecrets` returns. It is asked on every
 * call, so a secret that appears later (a token generated at start) is
 * covered; the forms are recomputed only when the set changes.
 */
export function createRedactor(getSecrets: () => readonly string[]): Redactor {
  let cachedKey: string | undefined;
  let cachedForms: string[] = [];
  const formsFor = (secrets: readonly string[]): string[] => {
    const usable = [...new Set(secrets.filter((secret) => typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH))].sort();
    const key = usable.join("\u0000");
    if (key !== cachedKey) {
      cachedKey = key;
      cachedForms = [...new Set(usable.flatMap(formsOf))].sort((a, b) => b.length - a.length);
    }
    return cachedForms;
  };
  return (text) => {
    const forms = formsFor(getSecrets());
    let out = text;
    for (const form of forms) {
      if (out.includes(form)) out = out.split(form).join(REDACTED);
    }
    return out;
  };
}

/**
 * The secrets the runtime knows of: the value of every provider key
 * environment variable the provider key registry declares (aliases
 * included), plus the `tokens` passed in (the API token, the loopback
 * token). Unset and empty values are left out.
 */
export function collectSecrets(tokens: ReadonlyArray<string | null | undefined> = [], env: NodeJS.ProcessEnv = process.env): string[] {
  const names = new Set<string>();
  for (const envVar of Object.values(PROVIDER_ENV_VARS)) {
    names.add(envVar);
    for (const alias of PROVIDER_ENV_ALIASES[envVar] ?? []) names.add(alias);
  }
  const values: string[] = [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) values.push(value);
  }
  for (const token of tokens) if (token) values.push(token);
  return values;
}
