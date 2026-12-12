/**
 * The execution API's configuration: where it binds, how it authenticates,
 * and which directories an HTTP caller's files may live in.
 *
 * The API binds 127.0.0.1 on an ephemeral port by default. Every request
 * carries `Authorization: Bearer <token>`; the token comes from
 * `VIBEFRAME_API_TOKEN`, else from the token file (`--api-token-file`, else
 * `<stateDir>/api-token`), which is generated owner-only (0600) the first
 * time and reused after. Authentication can be turned off only on a
 * loopback host: a non-loopback bind without it is refused with
 * `API_BIND_UNSAFE` before the runtime takes its lock or binds anything.
 *
 * Approving a job that waits for approval takes a second token, the
 * approval token, from `VIBEFRAME_API_APPROVAL_TOKEN`, else from its file
 * (`--api-approval-token-file`, else `<stateDir>/api-approval-token`),
 * made and checked the same way. It is the only credential the approve
 * route takes, and it opens no other route, so an agent handed the API
 * token can submit work but cannot approve its own spend. The two tokens
 * must differ. With authentication off there is no approval token, and
 * nothing approves over HTTP.
 *
 * An allowed root must not overlap the state directory (hold it, or lie
 * inside it) nor hold either token file: a caller could otherwise import
 * the approval token, the API token or the journal as an artifact and
 * download it. Such a root is refused at start, before anything binds.
 *
 * `checkApiOptions` is the part that needs no disk writes and runs before
 * the lock; `resolveApiConfig` reads or creates the token file after it.
 */

import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";

import { httpApiError, usageError, type StructuredError } from "../commands/output.js";
import { MAX_ARTIFACT_BYTES } from "../jobs/artifact-store.js";
import { apiApprovalTokenPath, apiTokenPath } from "../jobs/paths.js";
import { isInside, realPathOf } from "../utils/path-confine.js";
import type { HostResolver, RemoteRequest } from "./ssrf.js";

export const DEFAULT_API_HOST = "127.0.0.1";
/** 0: an ephemeral port, so concurrent runtimes never collide. */
export const DEFAULT_API_PORT = 0;
/** The largest JSON request body the API reads. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
/** The environment variable that sets the API token instead of the token file. */
export const API_TOKEN_ENV = "VIBEFRAME_API_TOKEN";
/** The environment variable that sets the approval token instead of its file. */
export const API_APPROVAL_TOKEN_ENV = "VIBEFRAME_API_APPROVAL_TOKEN";
/** The shortest token accepted from the environment or a token file. */
export const MIN_TOKEN_LENGTH = 16;

/** How a runtime's API is asked to run (flags of `vibe runtime start`, or a test). */
export interface ApiOptions {
  host?: string;
  port?: number;
  /** False turns authentication off; allowed only on a loopback host. Default true. */
  auth?: boolean;
  /** The token itself (tests); wins over the environment and the token file. */
  token?: string;
  /** Where the token is read from, or written to when missing. Default `<stateDir>/api-token`. */
  tokenFile?: string;
  /** The approval token itself (tests); wins over the environment and its file. */
  approvalToken?: string;
  /** Where the approval token is read from, or written to when missing. Default `<stateDir>/api-approval-token`. */
  approvalTokenFile?: string;
  /** Directories an HTTP caller's file parameters and `cwd` may name, besides its job workspace. */
  allowedRoots?: string[];
  /** The largest artifact upload accepted. Default `MAX_ARTIFACT_BYTES`. */
  maxUploadBytes?: number;
  /** Test seam: how the SSRF guard resolves a remote artifact URL's host. Default `dns.promises.lookup`. */
  resolveHost?: HostResolver;
  /** Test seam: how the SSRF guard connects to a checked address. Default `node:http(s)`. */
  remoteRequest?: RemoteRequest;
}

/** The test seams of the SSRF guard, passed through unchanged. */
type RemoteSeams = Pick<ApiOptions, "resolveHost" | "remoteRequest">;

/** The options after the checks that need nothing on disk. */
export interface CheckedApiOptions extends RemoteSeams {
  host: string;
  port: number;
  auth: boolean;
  token?: string;
  tokenFile?: string;
  approvalToken?: string;
  approvalTokenFile?: string;
  /** Resolved, symlinks followed. */
  allowedRoots: string[];
  maxUploadBytes: number;
}

export interface ApiConfig extends RemoteSeams {
  host: string;
  port: number;
  auth: boolean;
  /** Null when authentication is off. */
  token: string | null;
  /** The file the token was read from or written to; null when it came from the environment or the caller, or auth is off. */
  tokenFile: string | null;
  /** The only token the approve route takes; null when authentication is off. */
  approvalToken: string | null;
  /** Its file, as `tokenFile`. */
  approvalTokenFile: string | null;
  allowedRoots: string[];
  maxBodyBytes: number;
  maxUploadBytes: number;
}

/** A configuration the runtime refuses to start with; `failure` is the structured error to report. */
export class ApiConfigError extends Error {
  constructor(readonly failure: StructuredError) {
    super(failure.error);
    this.name = "ApiConfigError";
  }
}

function refuse(failure: StructuredError): never {
  throw new ApiConfigError(failure);
}

/** True for `localhost`, any 127.0.0.0/8 address, `::1`, and the IPv4-mapped form of a 127/8 address. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost") return true;
  if (isIP(h) === 4) return h.startsWith("127.");
  if (isIP(h) === 6) {
    if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    return mapped !== null && mapped[1].startsWith("127.");
  }
  return false;
}

/** The base URL of an API listening on `host:port`. */
export function apiUrlOf(host: string, port: number): string {
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/**
 * Check the options that need no disk writes: the host, the port, the
 * auth rule, the allowed roots (which must be existing directories) and
 * the upload limit. Throws `ApiConfigError`.
 */
export function checkApiOptions(options: ApiOptions = {}): CheckedApiOptions {
  const host = (options.host ?? DEFAULT_API_HOST).trim();
  if (host.length === 0) refuse(usageError("--api-host must not be empty."));
  const port = options.port ?? DEFAULT_API_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) refuse(usageError(`--api-port must be an integer from 0 to 65535, got "${String(options.port)}".`));
  const auth = options.auth !== false;
  if (!auth && !isLoopbackHost(host)) {
    refuse(
      httpApiError(
        "API_BIND_UNSAFE",
        `Refusing to serve the execution API on ${host} without authentication: anything that can reach that address could run jobs and spend on your provider keys.`,
        "Drop --api-no-auth (the runtime then requires its bearer token), or bind a loopback address such as 127.0.0.1.",
        { host, auth: false },
      ),
    );
  }
  const maxUploadBytes = options.maxUploadBytes ?? MAX_ARTIFACT_BYTES;
  if (!Number.isInteger(maxUploadBytes) || maxUploadBytes < 1) refuse(usageError("The upload limit must be a positive integer."));
  const allowedRoots: string[] = [];
  for (const root of options.allowedRoots ?? []) {
    let real: string;
    try {
      real = realPathOf(resolve(root));
    } catch {
      refuse(usageError(`--api-allow-root ${root} cannot be resolved (a dangling symlink?).`));
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(real).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) refuse(usageError(`--api-allow-root ${root} is not an existing directory.`));
    if (!allowedRoots.includes(real)) allowedRoots.push(real);
  }
  return {
    host,
    port,
    auth,
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.tokenFile !== undefined ? { tokenFile: resolve(options.tokenFile) } : {}),
    ...(options.approvalToken !== undefined ? { approvalToken: options.approvalToken } : {}),
    ...(options.approvalTokenFile !== undefined ? { approvalTokenFile: resolve(options.approvalTokenFile) } : {}),
    allowedRoots,
    maxUploadBytes,
    ...(options.resolveHost !== undefined ? { resolveHost: options.resolveHost } : {}),
    ...(options.remoteRequest !== undefined ? { remoteRequest: options.remoteRequest } : {}),
  };
}

function checkToken(token: string, where: string): string {
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) {
    refuse(usageError(`The API token from ${where} must be at least ${MIN_TOKEN_LENGTH} characters with no whitespace.`));
  }
  return token;
}

/** Read the token in `file`, or create the file with a new token (owner-only) when it does not exist. */
function tokenFromFile(file: string): string {
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const token = randomBytes(32).toString("hex");
    try {
      writeFileSync(file, `${token}\n`, { mode: 0o600, flag: "wx" });
      return token;
    } catch (written) {
      // Another runtime created it in between: read that one.
      if ((written as NodeJS.ErrnoException).code !== "EEXIST") {
        refuse(usageError(`Could not write the API token file ${file}: ${(written as Error).message}.`));
      }
      return tokenFromFile(file);
    }
  }
  if (!info.isFile()) refuse(usageError(`The API token file ${file} is not a regular file.`));
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) refuse(usageError(`The API token file ${file} belongs to another user.`));
  if ((info.mode & 0o077) !== 0) {
    refuse(usageError(`The API token file ${file} is readable or writable by other users.`, `Restrict it with: chmod 600 ${file}`));
  }
  return checkToken(readFileSync(file, "utf-8").trim(), file);
}

/** A token from the caller, else the environment variable, else its file (created when missing). */
function resolveToken(given: string | undefined, env: string, file: string): { token: string; file: string | null } {
  if (given !== undefined) return { token: checkToken(given, "the runtime options"), file: null };
  const fromEnv = process.env[env]?.trim();
  if (fromEnv) return { token: checkToken(fromEnv, env), file: null };
  return { token: tokenFromFile(file), file };
}

/**
 * The full configuration: the checked options plus the API token and the
 * approval token, each taken from the caller, else its environment
 * variable, else its file (created when missing). Run after the runtime
 * holds the state directory.
 */
export function resolveApiConfig(stateDir: string, checked: CheckedApiOptions): ApiConfig {
  const base = {
    host: checked.host,
    port: checked.port,
    auth: checked.auth,
    allowedRoots: checked.allowedRoots,
    maxBodyBytes: MAX_JSON_BODY_BYTES,
    maxUploadBytes: checked.maxUploadBytes,
    ...(checked.resolveHost !== undefined ? { resolveHost: checked.resolveHost } : {}),
    ...(checked.remoteRequest !== undefined ? { remoteRequest: checked.remoteRequest } : {}),
  };
  if (!checked.auth) return { ...base, token: null, tokenFile: null, approvalToken: null, approvalTokenFile: null };
  const api = resolveToken(checked.token, API_TOKEN_ENV, checked.tokenFile ?? apiTokenPath(stateDir));
  const approval = resolveToken(checked.approvalToken, API_APPROVAL_TOKEN_ENV, checked.approvalTokenFile ?? apiApprovalTokenPath(stateDir));
  if (approval.token === api.token) {
    refuse(
      usageError(
        "The approval token is the same as the API token, so whoever may submit work could also approve its spend.",
        `Give ${API_APPROVAL_TOKEN_ENV} (or the approval token file) a different value, or remove it to have one generated.`,
      ),
    );
  }
  refuseRootsOverRuntimeFiles(checked.allowedRoots, stateDir, [api.file, approval.file]);
  return { ...base, token: api.token, tokenFile: api.file, approvalToken: approval.token, approvalTokenFile: approval.file };
}

/**
 * Refuse an allowed root that holds the state directory, lies inside it,
 * or holds a token file, so no API caller can read the runtime's own files
 * through it. The roots are already real paths.
 */
function refuseRootsOverRuntimeFiles(roots: string[], stateDir: string, tokenFiles: Array<string | null>): void {
  const state = realPathOf(resolve(stateDir));
  const files = tokenFiles.filter((file): file is string => file !== null).map((file) => realPathOf(resolve(file)));
  for (const root of roots) {
    const exposed = isInside(state, root) || isInside(root, state) ? state : files.find((file) => isInside(file, root));
    if (exposed === undefined) continue;
    refuse(
      usageError(
        `--api-allow-root ${root} would let an API caller read ${exposed === state ? `the runtime's state directory ${state}` : `the token file ${exposed}`}, and with it the tokens that submit and approve work.`,
        "Allow a narrower directory that holds only media, beside the state directory rather than around or inside it, or keep the token files elsewhere.",
      ),
    );
  }
}
