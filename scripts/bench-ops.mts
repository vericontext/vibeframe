/**
 * @file scripts/bench-ops.mts
 * @description Operational benchmark of the built CLI: `pnpm bench:ops`.
 *
 * Measures, on this machine and against `packages/cli/dist/index.js`:
 *
 * - `cliStartup`: wall time of `vibe --version`, spawned N times.
 * - `jobSubmit`: latency of `POST /v1/jobs` for keyless mock `image.generate`
 *   jobs, against a runtime started on a temporary state directory.
 * - `hashing`: throughput of the take graph's `hashFile` on a generated file.
 * - `restartRecovery`: time from spawning `vibe runtime start` on a state
 *   directory that already holds jobs until `GET /v1/health` answers.
 *
 * Prints one JSON document on stdout (progress goes to stderr) recording the
 * hardware, the operating system, the versions, the commit and the sample
 * counts. A metric that cannot be measured is
 * `{ "status": "not_measured", "reason": "..." }`, never a made-up number.
 *
 * It writes only inside one `os.tmpdir()` directory, removed at the end,
 * unless `--out <path>` names a file for the JSON. It reads no provider key
 * (spawned processes get an environment without key-shaped variables, with
 * `.env` loading off and a temporary config home), uses only mock providers
 * and makes no network call beyond loopback to its own runtime.
 *
 * It is not part of `pnpm test`, `pnpm build`, `pnpm lint` or CI. Its
 * results are evidence of one run on one machine; do not quote a figure in a
 * document unless a committed results file produced by this script, with
 * its hardware and version record, holds it.
 *
 * Options (defaults keep a run well under two minutes):
 *   --out <path>               Also write the JSON document to this file.
 *   --startup-samples <n>      `vibe --version` spawns (default 10).
 *   --submit-samples <n>       Mock jobs submitted (default 20).
 *   --hash-samples <n>         Passes of hashFile over the file (default 5).
 *   --hash-mib <n>             Size of the hashed file in MiB (default 64).
 *   --restart-samples <n>      Runtime stop/start cycles (default 3).
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem, type as osType } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = join(repoRoot, "packages", "cli", "dist", "index.js");

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    "startup-samples": { type: "string" },
    "submit-samples": { type: "string" },
    "hash-samples": { type: "string" },
    "hash-mib": { type: "string" },
    "restart-samples": { type: "string" },
  },
});

function positive(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    process.stderr.write(`bench-ops: --${name} must be a positive integer, got ${JSON.stringify(raw)}\n`);
    process.exit(2);
  }
  return value;
}

const samples = {
  cliStartup: positive("startup-samples", values["startup-samples"], 10),
  jobSubmit: positive("submit-samples", values["submit-samples"], 20),
  hashing: positive("hash-samples", values["hash-samples"], 5),
  hashingFileBytes: positive("hash-mib", values["hash-mib"], 64) * 1024 * 1024,
  restartRecovery: positive("restart-samples", values["restart-samples"], 3),
};

/** How long one step may take before its metric is reported as not measured. */
const STEP_TIMEOUT_MS = 30_000;
const POLL_MS = 25;

type NotMeasured = { status: "not_measured"; reason: string };
type Measured = { status: "measured"; unit: string; samples: number } & Record<string, unknown>;
type Metric = Measured | NotMeasured;

const notMeasured = (reason: string): NotMeasured => ({ status: "not_measured", reason });

function progress(message: string): void {
  process.stderr.write(`[bench-ops] ${message}\n`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Rounded to microseconds so the JSON stays readable. */
const round = (value: number): number => Math.round(value * 1000) / 1000;

function summarize(values: number[]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  const mean = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return { min: round(sorted[0]), median: round(at(0.5)), p95: round(at(0.95)), max: round(sorted[sorted.length - 1]), mean: round(mean) };
}

function tryRun(command: string, args: string[], env?: NodeJS.ProcessEnv): string | null {
  try {
    return execFileSync(command, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], ...(env ? { env } : {}) }).trim();
  } catch {
    return null;
  }
}

const KEY_SHAPED = /_(API_KEY|API_SECRET|API_TOKEN|ACCESS_KEY_ID|SECRET_ACCESS_KEY)$/;

/**
 * The environment every spawned CLI gets: no key-shaped variable, no VibeFrame
 * setting from the shell (runtime URL, profile, local endpoint, config home),
 * no `.env` loading, and config and cache homes inside the temporary directory.
 */
function benchEnv(root: string, apiToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (KEY_SHAPED.test(name) || name.startsWith("VIBEFRAME_") || name.startsWith("VIBE_")) continue;
    env[name] = value;
  }
  const configHome = join(root, "config");
  const cacheHome = join(root, "cache");
  mkdirSync(configHome, { recursive: true });
  mkdirSync(cacheHome, { recursive: true });
  return {
    ...env,
    NO_COLOR: "1",
    CI: "true",
    VIBE_NO_DOTENV: "1",
    VIBEFRAME_CONFIG_HOME: configHome,
    VIBEFRAME_CACHE_HOME: cacheHome,
    VIBEFRAME_API_TOKEN: apiToken,
  };
}

// ── environment record ─────────────────────────────────────────────────────

function hardware() {
  const list = cpus();
  return { cpuModel: list[0]?.model.trim() ?? null, cores: list.length, memoryBytes: totalmem(), arch: arch() };
}

function versions() {
  const cliVersion = existsSync(cliEntry) ? tryRun(process.execPath, [cliEntry, "--version"]) : null;
  const ffmpegLine = tryRun("ffmpeg", ["-hide_banner", "-version"])?.split("\n")[0] ?? null;
  const ffmpeg = ffmpegLine?.match(/ffmpeg version (\S+)/)?.[1] ?? null;
  const commit = tryRun("git", ["-C", repoRoot, "rev-parse", "HEAD"]);
  const status = commit === null ? null : tryRun("git", ["-C", repoRoot, "status", "--porcelain"]);
  return {
    node: process.version,
    cli: cliVersion,
    ffmpeg,
    commit,
    ...(status !== null ? { dirty: status.length > 0 } : {}),
  };
}

// ── metrics ────────────────────────────────────────────────────────────────

function timeSpawn(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const started = performance.now();
    const child = spawn(process.execPath, [cliEntry, ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      const elapsed = performance.now() - started;
      if (code === 0) resolvePromise(elapsed);
      else reject(new Error(`vibe ${args.join(" ")} exited ${code}: ${stderr.trim().slice(0, 300)}`));
    });
  });
}

async function measureCliStartup(env: NodeJS.ProcessEnv): Promise<Metric> {
  if (!existsSync(cliEntry)) return notMeasured("packages/cli/dist/index.js does not exist; run pnpm build first.");
  try {
    // One unmeasured spawn so the first sample does not carry a cold file cache.
    await timeSpawn(["--version"], env);
    const times: number[] = [];
    for (let i = 0; i < samples.cliStartup; i += 1) times.push(await timeSpawn(["--version"], env));
    return { status: "measured", unit: "ms", samples: times.length, command: "vibe --version", ...summarize(times) };
  } catch (error) {
    return notMeasured(`vibe --version failed: ${errorText(error)}`);
  }
}

async function measureHashing(dir: string): Promise<Metric> {
  let hashFile: (path: string) => Promise<{ sha256: string; bytes: number }>;
  try {
    ({ hashFile } = await import("../packages/cli/src/takes/take.js"));
  } catch (error) {
    return notMeasured(`hashFile could not be loaded: ${errorText(error)}`);
  }
  const file = join(dir, "hash-input.bin");
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const stream = createWriteStream(file);
      stream.once("error", reject);
      const chunk = 4 * 1024 * 1024;
      let left = samples.hashingFileBytes;
      const write = () => {
        while (left > 0) {
          const size = Math.min(chunk, left);
          left -= size;
          if (!stream.write(randomBytes(size))) {
            stream.once("drain", write);
            return;
          }
        }
        stream.end(() => resolvePromise());
      };
      write();
    });
    // One unmeasured pass so every sample reads the file from the same cache state.
    await hashFile(file);
    const throughputs: number[] = [];
    const times: number[] = [];
    for (let i = 0; i < samples.hashing; i += 1) {
      const started = performance.now();
      const result = await hashFile(file);
      const elapsed = performance.now() - started;
      if (result.bytes !== samples.hashingFileBytes) throw new Error(`hashFile read ${result.bytes} bytes, expected ${samples.hashingFileBytes}`);
      times.push(elapsed);
      throughputs.push(result.bytes / (1024 * 1024) / (elapsed / 1000));
    }
    return {
      status: "measured",
      unit: "MiB/s",
      samples: throughputs.length,
      fileBytes: samples.hashingFileBytes,
      algorithm: "sha256",
      ...summarize(throughputs),
      elapsedMs: summarize(times),
    };
  } catch (error) {
    return notMeasured(`hashing failed: ${errorText(error)}`);
  }
}

type Runtime = { child: ChildProcess; apiUrl: string; readyMs: number; healthMs: number };

/** Spawn `vibe runtime start` and wait until its API answers `GET /v1/health`. */
async function startRuntime(stateDir: string, env: NodeJS.ProcessEnv, token: string): Promise<Runtime> {
  const started = performance.now();
  const child = spawn(
    process.execPath,
    [cliEntry, "runtime", "start", "--json", "--state-dir", stateDir, "--poll-interval", "50", "--api-host", "127.0.0.1", "--api-port", "0"],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const ready = await new Promise<{ apiUrl: string }>((resolvePromise, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`runtime not ready after ${STEP_TIMEOUT_MS} ms: ${stderr.trim().slice(-300)}`)), STEP_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const line = JSON.parse(stdout.slice(0, newline)) as { data?: { apiUrl?: unknown } };
        if (typeof line.data?.apiUrl !== "string") throw new Error("the ready line has no apiUrl");
        resolvePromise({ apiUrl: line.data.apiUrl });
      } catch (error) {
        reject(new Error(`unreadable ready line: ${errorText(error)}`));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`runtime exited ${code} before it was ready: ${stderr.trim().slice(-300)}`));
    });
  }).catch(async (error: unknown) => {
    await stopRuntime(child);
    throw error;
  });
  const readyMs = performance.now() - started;
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  for (;;) {
    try {
      const response = await fetch(`${ready.apiUrl}/v1/health`, { headers: { Authorization: `Bearer ${token}` } });
      if (response.status === 200) break;
    } catch {
      // Not serving yet.
    }
    if (Date.now() > deadline) {
      await stopRuntime(child);
      throw new Error(`GET /v1/health did not answer 200 within ${STEP_TIMEOUT_MS} ms`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return { child, apiUrl: ready.apiUrl, readyMs, healthMs: performance.now() - started };
}

/** SIGTERM the runtime and wait for it to exit (SIGKILL if it hangs). */
async function stopRuntime(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), STEP_TIMEOUT_MS);
  await exited;
  clearTimeout(timer);
}

const SETTLED = new Set(["completed", "failed", "cancelled", "unknown_external_state", "waiting_approval"]);

async function api(runtime: Runtime, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${runtime.apiUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: response.status, json };
}

function jobOf(json: unknown): { id: string; state: string } {
  const job = (json as { job?: { id?: unknown; state?: unknown } } | null)?.job;
  if (typeof job?.id !== "string" || typeof job.state !== "string") throw new Error(`unexpected response: ${JSON.stringify(json).slice(0, 300)}`);
  return { id: job.id, state: job.state };
}

async function measureRuntime(
  root: string,
  env: NodeJS.ProcessEnv,
  token: string,
): Promise<{ jobSubmit: Metric; restartRecovery: Metric }> {
  if (!existsSync(cliEntry)) {
    const reason = "packages/cli/dist/index.js does not exist; run pnpm build first.";
    return { jobSubmit: notMeasured(reason), restartRecovery: notMeasured(reason) };
  }
  const stateDir = join(root, "runtime-state");
  let runtime: Runtime;
  try {
    progress("starting a runtime on a temporary state directory");
    runtime = await startRuntime(stateDir, env, token);
  } catch (error) {
    const reason = `the runtime did not start: ${errorText(error)}`;
    return { jobSubmit: notMeasured(reason), restartRecovery: notMeasured(reason) };
  }

  let jobSubmit: Metric;
  const ids: string[] = [];
  try {
    progress(`submitting ${samples.jobSubmit} mock image.generate jobs`);
    const times: number[] = [];
    for (let i = 0; i < samples.jobSubmit; i += 1) {
      const body = {
        operation: "image.generate",
        params: { provider: "mock", prompt: `bench-ops sample ${i}`, width: 64, height: 64, output: `bench-${i}.png` },
      };
      const started = performance.now();
      const response = await api(runtime, token, "POST", "/v1/jobs", body);
      const elapsed = performance.now() - started;
      if (response.status !== 201) throw new Error(`POST /v1/jobs answered ${response.status}: ${JSON.stringify(response.json).slice(0, 300)}`);
      ids.push(jobOf(response.json).id);
      times.push(elapsed);
    }
    // Every job settles before the restart, so the restart recovers a store of finished jobs.
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    const states = new Map<string, string>();
    for (const id of ids) {
      for (;;) {
        const state = jobOf((await api(runtime, token, "GET", `/v1/jobs/${id}`)).json).state;
        if (SETTLED.has(state)) {
          states.set(id, state);
          break;
        }
        if (Date.now() > deadline) throw new Error(`job ${id} did not settle within ${STEP_TIMEOUT_MS} ms (state ${state})`);
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    }
    const notCompleted = [...states.entries()].filter(([, state]) => state !== "completed");
    if (notCompleted.length > 0) throw new Error(`jobs did not complete: ${notCompleted.map(([id, state]) => `${id} ${state}`).join(", ")}`);
    jobSubmit = {
      status: "measured",
      unit: "ms",
      samples: times.length,
      operation: "image.generate",
      provider: "mock",
      route: "POST /v1/jobs",
      ...summarize(times),
    };
  } catch (error) {
    jobSubmit = notMeasured(`job submission failed: ${errorText(error)}`);
  }

  let restartRecovery: Metric;
  try {
    const health = (await api(runtime, token, "GET", "/v1/health")).json as { counts?: Record<string, number> } | null;
    const jobsInStore = Object.values(health?.counts ?? {}).reduce((sum, n) => sum + n, 0);
    if (jobsInStore === 0) throw new Error("the store holds no job to recover (job submission did not leave any)");
    await stopRuntime(runtime.child);
    progress(`restarting the runtime ${samples.restartRecovery} time(s) with ${jobsInStore} job(s) in the store`);
    const ready: number[] = [];
    const healthy: number[] = [];
    for (let i = 0; i < samples.restartRecovery; i += 1) {
      runtime = await startRuntime(stateDir, env, token);
      ready.push(runtime.readyMs);
      healthy.push(runtime.healthMs);
      await stopRuntime(runtime.child);
    }
    restartRecovery = {
      status: "measured",
      unit: "ms",
      samples: healthy.length,
      jobsInStore,
      measuredUntil: "GET /v1/health answers 200",
      ...summarize(healthy),
      readyLineMs: summarize(ready),
    };
  } catch (error) {
    restartRecovery = notMeasured(`restart failed: ${errorText(error)}`);
  } finally {
    await stopRuntime(runtime.child);
  }
  return { jobSubmit, restartRecovery };
}

// ── run ────────────────────────────────────────────────────────────────────

const root = await mkdtemp(join(tmpdir(), "vibe-bench-ops-"));
const startedAt = new Date().toISOString();
let document: Record<string, unknown>;
try {
  const token = randomBytes(24).toString("hex");
  const env = benchEnv(root, token);

  progress(`measuring CLI startup (${samples.cliStartup} spawns of vibe --version)`);
  const cliStartup = await measureCliStartup(env);
  const { jobSubmit, restartRecovery } = await measureRuntime(root, env, token);
  progress(`measuring hashing throughput (${samples.hashing} passes over ${samples.hashingFileBytes} bytes)`);
  const hashing = await measureHashing(root);

  document = {
    benchmark: "vibeframe-ops",
    schemaVersion: "1",
    startedAt,
    finishedAt: new Date().toISOString(),
    hardware: hardware(),
    os: { platform: platform(), type: osType(), release: release() },
    versions: versions(),
    samples,
    metrics: { cliStartup, jobSubmit, hashing, restartRecovery },
  };
} finally {
  await rm(root, { recursive: true, force: true });
}

const json = `${JSON.stringify(document, null, 2)}\n`;
process.stdout.write(json);
if (values.out !== undefined) {
  const out = resolve(values.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, json);
  progress(`wrote ${out}`);
}
