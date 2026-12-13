/**
 * What this machine can run locally: the FFmpeg tools, CPU count, memory,
 * free disk under the state directory, the configured local endpoints with
 * their reachability, and the runtime's local concurrency limit.
 *
 * `detectLocalResources` writes nothing and never throws on a probe: a
 * tool that does not answer is unavailable, a figure that cannot be read
 * is null, and an endpoint that does not answer within the timeout is
 * unreachable. Endpoints are reported by origin only
 * (`execution/local-endpoints.ts`), so no credential, path or query from
 * a configured URL reaches the output.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { availableParallelism, cpus, freemem, totalmem } from "node:os";
import { dirname, resolve } from "node:path";

import {
  DEFAULT_PROBE_TIMEOUT_MS,
  readLocalEndpoints,
  reportLocalEndpoints,
  type ReadLocalEndpointsOptions,
  type ReportedLocalEndpoint,
} from "../execution/local-endpoints.js";

const GIB = 1024 ** 3;
/** How long `ffmpeg -version` / `ffprobe -version` may take. */
const TOOL_TIMEOUT_MS = 5_000;

export interface LocalTool {
  available: boolean;
  /** The version the tool reports; null when it is unavailable or does not say. */
  version: string | null;
}

/** The local concurrency limit and where it came from: derived from the machine, or given as an option. */
export interface LocalConcurrency {
  limit: number;
  source: "derived" | "option";
}

/** What this machine can run locally. */
export interface LocalResources {
  ffmpeg: LocalTool;
  ffprobe: LocalTool;
  cpuCount: number;
  memory: { totalBytes: number; freeBytes: number | null };
  /** Free space on the file system that holds the state directory (or its nearest existing parent). */
  disk: { freeBytes: number | null };
  localEndpoints: ReportedLocalEndpoint[];
  localConcurrency: LocalConcurrency;
}

/** The number of CPUs this process may use. */
export function cpuCountOf(): number {
  const count = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
  return Number.isInteger(count) && count > 0 ? count : 1;
}

/**
 * The default local concurrency limit: how many local jobs (FFmpeg work,
 * local providers) may run at once. One job per two CPUs and per 2 GiB of
 * memory, at least one, and never more than the runtime's `concurrency`:
 *
 *   min(concurrency, max(1, floor(cpus / 2)), max(1, floor(totalGiB / 2)))
 *
 * An FFmpeg encode uses several cores and a local model server a lot of
 * memory, so local work is bounded by the machine while remote jobs (which
 * mostly wait on a provider) keep the runtime's full concurrency.
 */
export function deriveLocalConcurrency(cpuCount: number, totalMemoryBytes: number, concurrency: number): number {
  const byCpu = Number.isFinite(cpuCount) ? Math.max(1, Math.floor(cpuCount / 2)) : 1;
  const byMemory = Number.isFinite(totalMemoryBytes) ? Math.max(1, Math.floor(totalMemoryBytes / (2 * GIB))) : 1;
  return Math.max(1, Math.min(concurrency, byCpu, byMemory));
}

/**
 * The effective local concurrency: the given option, else the derived
 * limit. Throws when the option is not a positive integer or is above
 * `concurrency` (no more local jobs can run than jobs at all).
 */
export function resolveLocalConcurrency(concurrency: number, option?: number): LocalConcurrency {
  if (option === undefined) return { limit: deriveLocalConcurrency(cpuCountOf(), totalmem(), concurrency), source: "derived" };
  if (!Number.isInteger(option) || option < 1) throw new Error("localConcurrency must be a positive integer");
  if (option > concurrency) throw new Error(`localConcurrency (${option}) must not be above concurrency (${concurrency})`);
  return { limit: option, source: "option" };
}

/** Run `<tool> -version` and read the version from its first line. */
function probeTool(tool: "ffmpeg" | "ffprobe"): Promise<LocalTool> {
  return new Promise((resolveTool) => {
    try {
      execFile(tool, ["-version"], { timeout: TOOL_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) {
          resolveTool({ available: false, version: null });
          return;
        }
        const match = new RegExp(`${tool} version (\\S+)`).exec(String(stdout));
        resolveTool({ available: true, version: match ? match[1] : null });
      });
    } catch {
      resolveTool({ available: false, version: null });
    }
  });
}

/** Free bytes for unprivileged use on the file system holding `dir`, or its nearest existing parent; null when it cannot be read. */
async function freeDiskBytes(dir: string): Promise<number | null> {
  let at = resolve(dir);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    const stats = await statfs(at);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

export interface DetectLocalResourcesOptions extends ReadLocalEndpointsOptions {
  /** The runtime's effective local concurrency limit. */
  localConcurrency: LocalConcurrency;
  /** How long each endpoint probe waits, in ms. */
  probeTimeoutMs?: number;
}

/** What this machine can run locally; writes nothing, and a failed probe is null or unreachable. */
export async function detectLocalResources(stateDir: string, options: DetectLocalResourcesOptions): Promise<LocalResources> {
  const endpointOptions: ReadLocalEndpointsOptions = {
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
  };
  const [ffmpeg, ffprobe, freeBytes, localEndpoints] = await Promise.all([
    probeTool("ffmpeg"),
    probeTool("ffprobe"),
    freeDiskBytes(stateDir),
    readLocalEndpoints(endpointOptions).then((endpoints) => reportLocalEndpoints(endpoints, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS)),
  ]);
  const free = freemem();
  return {
    ffmpeg,
    ffprobe,
    cpuCount: cpuCountOf(),
    memory: { totalBytes: totalmem(), freeBytes: Number.isFinite(free) && free >= 0 ? free : null },
    disk: { freeBytes },
    localEndpoints,
    localConcurrency: { ...options.localConcurrency },
  };
}
