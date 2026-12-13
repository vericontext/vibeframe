/**
 * The local generation endpoints configured on this machine.
 *
 * An endpoint is an http(s) URL on a loopback host (`localhost`, 127/8,
 * `::1`): a model server the user runs on this machine. It is read from
 * the environment (`VIBEFRAME_LOCAL_IMAGE_ENDPOINT`), else from
 * `localEndpoints.image` in the user config (`config.yaml` under
 * `$VIBEFRAME_CONFIG_HOME`, else ~/.vibeframe), never from a project
 * config: a project directory travels with a checkout.
 *
 * A value that is not a URL, is not http(s), or names a host that is not a
 * loopback address is reported as invalid and never used or contacted.
 * What is reported about an endpoint is its origin only (scheme, host and
 * port): a configured URL may carry credentials, a path or a query, and
 * none of them reaches any output. The message that says why a value is
 * invalid never repeats the value.
 *
 * A valid image endpoint makes the `local` provider of image.generate
 * appear in the capability listing (`configuredLocalEndpoint`); whether it
 * answers is asked only when a request is routed or run.
 *
 * `probeEndpoint` makes one bounded request with `node:http` (not `fetch`,
 * so nothing that replaces `fetch` sees it): any HTTP answer is reachable,
 * a refused connection, an error or the timeout is unreachable, and it
 * never throws.
 */

import { readFileSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

import { parse as parseYaml } from "yaml";

import { isLoopbackHost } from "../api/config.js";
import { LEGACY_USER_CONFIG_PATH, USER_CONFIG_PATH, type VibeConfig } from "../config/index.js";

/** The environment variable that names the local image endpoint; it wins over the config file. */
export const LOCAL_IMAGE_ENDPOINT_ENV = "VIBEFRAME_LOCAL_IMAGE_ENDPOINT";

/** The kinds of local endpoint, and where each is configured. */
export const LOCAL_ENDPOINT_KINDS = ["image"] as const;
export type LocalEndpointKind = (typeof LOCAL_ENDPOINT_KINDS)[number];

const ENV_OF: Record<LocalEndpointKind, string> = { image: LOCAL_IMAGE_ENDPOINT_ENV };

/** How long a reachability probe waits by default, in ms. */
export const DEFAULT_PROBE_TIMEOUT_MS = 1_000;

/** One configured local endpoint, as it was read. */
export interface LocalEndpoint {
  kind: LocalEndpointKind;
  source: "env" | "config";
  /** `scheme://host:port` of a parseable http(s) URL; null when the value is not one. */
  origin: string | null;
  /** True for an http(s) URL on a loopback host: the only kind that is used. */
  valid: boolean;
  /** Why the value is not used; absent when it is valid. Never contains the value. */
  problem?: string;
  /** The URL to call, without credentials, query or fragment; null when invalid. Internal: never reported. */
  url: string | null;
}

/** What is reported about a configured endpoint: no credentials, path or query. */
export interface ReportedLocalEndpoint {
  kind: LocalEndpointKind;
  source: "env" | "config";
  origin: string | null;
  valid: boolean;
  /** False for an invalid endpoint, which is never probed. */
  reachable: boolean;
  problem?: string;
}

/** Parse one configured value into an endpoint, valid only for an http(s) URL on a loopback host. */
export function parseLocalEndpoint(kind: LocalEndpointKind, source: "env" | "config", raw: string): LocalEndpoint {
  const where = source === "env" ? ENV_OF[kind] : `localEndpoints.${kind} in the user config`;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { kind, source, origin: null, valid: false, problem: `${where} is not a URL.`, url: null };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind, source, origin: null, valid: false, problem: `${where} is not an http or https URL.`, url: null };
  }
  const origin = url.origin;
  if (!isLoopbackHost(url.hostname)) {
    return {
      kind,
      source,
      origin,
      valid: false,
      problem: `${where} names a host that is not a loopback address; a local endpoint must run on this machine (localhost, 127.0.0.1 or ::1).`,
      url: null,
    };
  }
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return { kind, source, origin, valid: true, url: url.href };
}

export interface ReadLocalEndpointsOptions {
  /** The environment to read; default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The user config; default: loaded from the user config file. */
  config?: VibeConfig | null;
}

/**
 * The configured local endpoints, one per kind that is set: the
 * environment variable when it is non-empty, else the user config (the
 * file `loadConfig({ scope: "user" })` reads). Synchronous, because the
 * capability descriptors that list the `local` provider are built
 * synchronously on every call.
 */
export function readLocalEndpoints(options: ReadLocalEndpointsOptions = {}): LocalEndpoint[] {
  let config: VibeConfig | null | undefined = options.config;
  let configProblem: string | undefined;
  if (config === undefined) {
    try {
      config = readUserConfigFile([USER_CONFIG_PATH, LEGACY_USER_CONFIG_PATH]);
    } catch {
      config = null;
      configProblem = "The user config cannot be read, so its local endpoints are not used.";
    }
  }
  return endpointsFrom(options.env ?? process.env, config, configProblem);
}

/** The last parse of the user config, kept while the file's path, size and mtime stay the same. */
let cachedConfig: { key: string; config: VibeConfig | null } | undefined;

/**
 * The first of `paths` that exists, parsed as YAML, or null when none
 * does. The parse is kept until the file's path, size or mtime changes,
 * because the capability listing reads it on every call and the runtime
 * lists capabilities on every scheduling pass. A file that does not parse
 * throws, every time.
 */
export function readUserConfigFile(paths: readonly string[]): VibeConfig | null {
  for (const path of paths) {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) continue;
    const key = `${path}\0${info.size}\0${info.mtimeMs}`;
    if (cachedConfig?.key === key) return cachedConfig.config;
    const config = (parseYaml(readFileSync(path, "utf-8")) as VibeConfig | null) ?? null;
    cachedConfig = { key, config };
    return config;
  }
  return null;
}

/** The configured endpoint of `kind` when it is valid (an http(s) URL on a loopback host), else undefined. */
export function configuredLocalEndpoint(kind: LocalEndpointKind, options: ReadLocalEndpointsOptions = {}): LocalEndpoint | undefined {
  return readLocalEndpoints(options).find((endpoint) => endpoint.kind === kind && endpoint.valid && endpoint.url !== null);
}

function endpointsFrom(env: NodeJS.ProcessEnv, config: VibeConfig | null, configProblem: string | undefined): LocalEndpoint[] {
  const endpoints: LocalEndpoint[] = [];
  for (const kind of LOCAL_ENDPOINT_KINDS) {
    const fromEnv = env[ENV_OF[kind]]?.trim();
    if (fromEnv) {
      endpoints.push(parseLocalEndpoint(kind, "env", fromEnv));
      continue;
    }
    if (configProblem) {
      // An unreadable config is reported, not taken as "nothing configured".
      endpoints.push({ kind, source: "config", origin: null, valid: false, problem: configProblem, url: null });
      continue;
    }
    const fromConfig: unknown = (config?.localEndpoints as Record<string, unknown> | undefined)?.[kind];
    if (fromConfig === undefined || fromConfig === null || fromConfig === "") continue;
    endpoints.push(
      typeof fromConfig === "string"
        ? parseLocalEndpoint(kind, "config", fromConfig)
        : { kind, source: "config", origin: null, valid: false, problem: `localEndpoints.${kind} in the user config is not a string.`, url: null },
    );
  }
  return endpoints;
}

/**
 * Whether anything answers at `url`: one request, bounded by `timeoutMs`.
 * Any HTTP status is reachable; a refused connection, an error or the
 * timeout is not. Never throws.
 */
export function probeEndpoint(url: string, timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      resolveProbe(reachable);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    let req: ReturnType<typeof httpRequest> | undefined;
    try {
      const target = new URL(url);
      const send = target.protocol === "https:" ? httpsRequest : target.protocol === "http:" ? httpRequest : undefined;
      if (!send) {
        finish(false);
        return;
      }
      req = send(target, { method: "GET", headers: { Accept: "*/*" } }, (res) => {
        res.resume();
        finish(true);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

/** What is reported about each configured endpoint, valid ones probed in parallel. */
export async function reportLocalEndpoints(endpoints: readonly LocalEndpoint[], timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS): Promise<ReportedLocalEndpoint[]> {
  return Promise.all(
    endpoints.map(async (endpoint) => ({
      kind: endpoint.kind,
      source: endpoint.source,
      origin: endpoint.origin,
      valid: endpoint.valid,
      reachable: endpoint.valid && endpoint.url !== null ? await probeEndpoint(endpoint.url, timeoutMs) : false,
      ...(endpoint.problem !== undefined ? { problem: endpoint.problem } : {}),
    })),
  );
}
