/**
 * Named remote runtimes for `vibe job --runtime-profile <name>` (or
 * `$VIBEFRAME_RUNTIME_PROFILE`).
 *
 * A profile lives under `runtimes.<name>` in the user config
 * (`config.yaml` under `$VIBEFRAME_CONFIG_HOME`, else ~/.vibeframe) and
 * names a runtime's API URL and where its token is, never the token:
 *
 *   runtimes:
 *     studio:
 *       url: http://10.0.0.5:4711
 *       tokenEnv: STUDIO_RUNTIME_TOKEN
 *     render-box:
 *       url: http://render-box.internal:4711
 *       tokenFile: ~/.vibeframe/render-box-token
 *
 * Profiles are read from the user config only, never from a project
 * config: a project directory travels with a checkout, and it must not be
 * able to aim one of the user's tokens at a URL of its choosing.
 *
 * A profile has at most one token source. The token is read when the
 * command runs, from the named environment variable or from a regular
 * file that only its owner can read or write (as the runtime's own token
 * files), and it goes only to the profile's URL. No error and no output
 * carries the token.
 */

import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import type { RuntimeTarget } from "../api/client.js";
import { usageError, type StructuredError } from "../commands/output.js";
import { ConfigFileError, loadConfig, USER_CONFIG_DIR, USER_CONFIG_PATH, type VibeConfig } from "./index.js";

/** The environment variable that selects a profile when no flag names a runtime. */
export const RUNTIME_PROFILE_ENV = "VIBEFRAME_RUNTIME_PROFILE";

const PROFILE_FIELDS = ["url", "tokenEnv", "tokenFile"] as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type RuntimeProfileResult = { ok: true; target: RuntimeTarget } | { ok: false; failure: StructuredError };

export interface ResolveRuntimeProfileOptions {
  /** The user config to read the profile from; default: loaded from the user config file. */
  config?: VibeConfig | null;
  /** Where that config came from, for messages. Default: the user config path. */
  configPath?: string;
  /** The directory a relative `tokenFile` resolves against. Default: the user config directory. */
  configDir?: string;
  /** The environment a `tokenEnv` is read from. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function refuse(message: string, suggestion?: string): RuntimeProfileResult {
  return { ok: false, failure: usageError(message, suggestion) };
}

/** A `tokenFile` as an absolute path: `~/` is the home directory, a relative path is under the config directory. */
function tokenFilePath(file: string, configDir: string): string {
  if (file === "~" || file.startsWith("~/")) return resolve(homedir(), file.slice(2));
  return isAbsolute(file) ? file : resolve(configDir, file);
}

/** The token in an owner-only regular file, or why it cannot be used. */
function tokenFromFile(name: string, file: string): { token: string } | { failure: StructuredError } {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { failure: usageError(`The token file of runtime profile "${name}" (${file}) cannot be read${code ? ` (${code})` : ""}.`, "Check tokenFile in the profile, or create the file with the runtime's API token and chmod 600 it.") };
  }
  if (!info.isFile()) return { failure: usageError(`The token file of runtime profile "${name}" (${file}) is not a regular file.`) };
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) return { failure: usageError(`The token file of runtime profile "${name}" (${file}) belongs to another user.`) };
  if ((info.mode & 0o077) !== 0) {
    return { failure: usageError(`The token file of runtime profile "${name}" (${file}) is readable or writable by other users; it was not read.`, `Restrict it with: chmod 600 ${file}`) };
  }
  let text: string;
  try {
    text = readFileSync(file, "utf-8");
  } catch (error) {
    return { failure: usageError(`The token file of runtime profile "${name}" (${file}) cannot be read: ${(error as Error).message}.`) };
  }
  const token = text.trim();
  if (token.length === 0 || /\s/.test(token)) return { failure: usageError(`The token file of runtime profile "${name}" (${file}) must hold one token with no whitespace.`) };
  return { token };
}

/** The user config, or the usage error that says why it cannot be read. */
async function userConfig(): Promise<{ config: VibeConfig | null } | { failure: StructuredError }> {
  try {
    return { config: await loadConfig({ scope: "user" }) };
  } catch (error) {
    const where = error instanceof ConfigFileError ? error.path : USER_CONFIG_PATH;
    return { failure: usageError(`The runtime profiles cannot be read: the user config at ${where} is not valid YAML.`, "Fix or remove the file, then try again.") };
  }
}

/**
 * The runtime a named profile points to, with its token when it has a
 * token source, or a usage error: an unknown name (naming the defined
 * ones), a profile without a URL, with both token sources, with a field it
 * does not know (a token written into the config is refused), or with a
 * token source that gives no usable token.
 */
export async function resolveRuntimeProfile(name: string, options: ResolveRuntimeProfileOptions = {}): Promise<RuntimeProfileResult> {
  const configPath = options.configPath ?? USER_CONFIG_PATH;
  const configDir = options.configDir ?? USER_CONFIG_DIR;
  const env = options.env ?? process.env;
  let config = options.config;
  if (config === undefined) {
    const loaded = await userConfig();
    if ("failure" in loaded) return { ok: false, failure: loaded.failure };
    config = loaded.config;
  }

  const defineHint = `Define it in ${configPath} under runtimes.${name || "<name>"} with url and tokenEnv or tokenFile.`;
  if (name.length === 0) return refuse("--runtime-profile needs a profile name.", defineHint);
  const declared: unknown = config?.runtimes;
  if (declared !== undefined && declared !== null && !isObject(declared)) return refuse(`runtimes in ${configPath} must be a map of profile names to profiles.`);
  const runtimes = isObject(declared) ? declared : undefined;
  const defined = runtimes ? Object.keys(runtimes) : [];
  if (!runtimes || !Object.prototype.hasOwnProperty.call(runtimes, name)) {
    const which = defined.length > 0 ? `Defined profiles: ${defined.join(", ")}.` : "No runtime profiles are defined.";
    return refuse(`No runtime profile "${name}" in ${configPath}. ${which}`, defineHint);
  }

  const profile = runtimes[name];
  if (!isObject(profile)) return refuse(`Runtime profile "${name}" in ${configPath} must be a map with url and tokenEnv or tokenFile.`);
  for (const field of Object.keys(profile)) {
    if (!(PROFILE_FIELDS as readonly string[]).includes(field)) {
      return refuse(
        `Runtime profile "${name}" in ${configPath} has an unknown field "${field}".`,
        `Its fields are ${PROFILE_FIELDS.join(", ")}. A profile names where its token is (tokenEnv or tokenFile), never the token itself.`,
      );
    }
  }

  const { url, tokenEnv, tokenFile } = profile;
  if (typeof url !== "string" || url.length === 0) return refuse(`Runtime profile "${name}" in ${configPath} needs url, the runtime's apiUrl.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return refuse(`The url of runtime profile "${name}" is not a URL.`, "Give the runtime's apiUrl, e.g. http://127.0.0.1:4711 (vibe runtime status shows it).");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return refuse(`The url of runtime profile "${name}" must be an http or https URL, not ${parsed.protocol}.`);
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    return refuse(`The url of runtime profile "${name}" is the API's base URL: no query, fragment, or credentials (give the token with tokenEnv or tokenFile).`);
  }

  if (tokenEnv !== undefined && tokenFile !== undefined) {
    return refuse(`Runtime profile "${name}" in ${configPath} has both tokenEnv and tokenFile; give one of them.`);
  }
  if (tokenEnv !== undefined) {
    if (typeof tokenEnv !== "string" || !ENV_NAME.test(tokenEnv)) return refuse(`The tokenEnv of runtime profile "${name}" must be an environment variable name.`);
    const token = env[tokenEnv]?.trim();
    if (!token) return refuse(`Runtime profile "${name}" reads its token from $${tokenEnv}, which is not set.`, `Set ${tokenEnv} to the runtime's API token.`);
    if (/\s/.test(token)) return refuse(`The token in $${tokenEnv} of runtime profile "${name}" must have no whitespace.`);
    return { ok: true, target: { url, token } };
  }
  if (tokenFile !== undefined) {
    if (typeof tokenFile !== "string" || tokenFile.length === 0) return refuse(`The tokenFile of runtime profile "${name}" must be a path.`);
    const read = tokenFromFile(name, tokenFilePath(tokenFile, configDir));
    if ("failure" in read) return { ok: false, failure: read.failure };
    return { ok: true, target: { url, token: read.token } };
  }
  return { ok: true, target: { url } };
}
