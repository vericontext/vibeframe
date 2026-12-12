/**
 * Test helpers that run a real VibeFrame runtime for the SDK tests, as its
 * own OS process, never a stub of the server.
 *
 * - `startRuntime` spawns the built CLI: `node ../cli/dist/index.js runtime
 *   start --state-dir <dir> --api-port 0 --show-api-token --json`.
 * - `startFixture` spawns the CLI's test fixture (`node --import tsx
 *   ../cli/src/testing/runtime-fixture.ts --state-dir <dir> --gate-file
 *   <file>`): a real runtime on the fake provider network whose simulated
 *   video jobs keep running until the gate file exists.
 *
 * Both read `apiUrl` and `apiToken` from the one JSON ready line. The CLI
 * is reached by path only, so nothing here makes the SDK depend on it.
 * Every child is tracked and `stopAll` kills them; call it in `afterEach`.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const SDK_ROOT = resolve(here, "../..");
export const CLI = resolve(SDK_ROOT, "../cli/dist/index.js");
const FIXTURE = resolve(SDK_ROOT, "../cli/src/testing/runtime-fixture.ts");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const READY_TIMEOUT_MS = 20_000;

export interface Sandbox {
  /** A fresh directory (symlinks resolved) holding everything below. */
  root: string;
  stateDir: string;
  /** An environment with no provider keys, no .env, an empty config home, and takes off. */
  env: NodeJS.ProcessEnv;
}

export interface Runtime {
  child: ChildProcess;
  apiUrl: string;
  apiToken: string;
}

const children = new Set<ChildProcess>();
const roots = new Set<string>();

/** A fresh root with a state directory path (not created) and a hermetic environment. */
export function sandbox(prefix = "vibe-sdk-"): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.add(root);
  const config = join(root, ".config");
  mkdirSync(config);
  return {
    root,
    stateDir: join(root, "state"),
    env: { PATH: process.env.PATH ?? "", HOME: root, VIBE_NO_DOTENV: "1", VIBEFRAME_CONFIG_HOME: config, VIBE_TAKES: "off" },
  };
}

/** Track a spawned child so `stopAll` kills it. */
export function track(child: ChildProcess): ChildProcess {
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

/** SIGKILL every child still running and remove every sandbox. */
export async function stopAll(): Promise<void> {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((done) => {
          children.delete(child);
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once("exit", () => done());
          child.kill("SIGKILL");
        }),
    ),
  );
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
}

function waitForReady(child: ChildProcess, what: string): Promise<Runtime> {
  let stdout = "";
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} was not ready within ${READY_TIMEOUT_MS} ms; stderr: ${stderr}`)), READY_TIMEOUT_MS);
    const onExit = (code: number | null, signal: string | null) => {
      clearTimeout(timer);
      reject(new Error(`${what} exited (${code ?? signal}) before it was ready; stderr: ${stderr}`));
    };
    child.once("exit", onExit);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      child.off("exit", onExit);
      try {
        // `vibe runtime start --json` wraps its ready line in the CLI envelope; the fixture prints it bare.
        const line = JSON.parse(stdout.slice(0, newline)) as { data?: Record<string, unknown> } & Record<string, unknown>;
        const ready = line.data ?? line;
        if (typeof ready.apiUrl !== "string" || typeof ready.apiToken !== "string") throw new Error("no apiUrl or apiToken");
        resolveReady({ child, apiUrl: ready.apiUrl, apiToken: ready.apiToken });
      } catch (error) {
        reject(new Error(`${what} printed a ready line without apiUrl and apiToken: ${stdout} (${String(error)})`));
      }
    });
  });
}

/** Start `vibe runtime start` from the built CLI on the sandbox's state directory. */
export function startRuntime(box: Sandbox, extra: string[] = []): Promise<Runtime> {
  const child = track(
    spawn(process.execPath, [CLI, "runtime", "start", "--state-dir", box.stateDir, "--api-port", "0", "--show-api-token", "--json", ...extra], {
      cwd: box.root,
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  return waitForReady(child, "vibe runtime start");
}

/** Start the CLI's runtime fixture on the fake provider network; video jobs run until `gateFile` exists. */
export function startFixture(box: Sandbox, gateFile: string, extra: string[] = []): Promise<Runtime> {
  const child = track(
    spawn(process.execPath, ["--import", TSX, FIXTURE, "--state-dir", box.stateDir, "--gate-file", gateFile, "--poll-interval", "50", ...extra], {
      cwd: box.root,
      env: box.env,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  return waitForReady(child, "the runtime fixture");
}

export interface Exited {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a Node script (the built CLI by default) to its end. */
export function runNode(args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<Exited> {
  return new Promise((resolveRun) => {
    const child = track(
      execFile(process.execPath, args, { cwd: options.cwd, env: options.env, encoding: "utf-8", timeout: options.timeoutMs ?? 30_000 }, (_error, stdout, stderr) => {
        resolveRun({ code: child.exitCode, stdout, stderr });
      }),
    );
  });
}

/** Run the built CLI to its end, e.g. `vibe policy set`. */
export function runCli(box: Sandbox, args: string[]): Promise<Exited> {
  return runNode([CLI, ...args], { cwd: box.root, env: box.env });
}
