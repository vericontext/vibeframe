/**
 * A real runtime OS process on the fake provider network, for tests that
 * kill it without any graceful shutdown.
 *
 * Test-only: nothing in `src/index.ts` imports it, so it is not in the CLI
 * bundle. Run it as `node --import tsx runtime-fixture.ts --state-dir <dir>`
 * with these options (each also readable from the environment variable in
 * brackets):
 *
 * - `--state-dir <dir>` (`VIBEFRAME_RUNTIME_DIR`): the runtime's state directory.
 * - `--request-log <file>` (`VIBE_FIXTURE_REQUEST_LOG`): the simulated
 *   provider appends every request it receives here, one JSON line each,
 *   so the counts survive a SIGKILL. On start the fixture appends one
 *   `{"marker":"runtime-start",...}` line, so a reader can tell requests
 *   made after a restart from those made before it.
 * - `--gate-file <file>` (`VIBE_FIXTURE_GATE_FILE`): simulated video jobs
 *   keep running until this file exists.
 * - `--poll-interval <ms>` (`VIBE_FIXTURE_POLL_INTERVAL_MS`, default 50).
 * - `--policy-file <file>` (`VIBE_FIXTURE_POLICY_FILE`): copy this execution
 *   policy into the state directory (through `writePolicy`, so an invalid
 *   one stops the fixture) before the runtime starts. A `policy.json`
 *   already in the state directory is used as it is.
 * - `--api-allow-root <dir>` (repeatable): a directory the HTTP execution
 *   API lets callers name files in.
 * - `--api-port <port>` (default 0, an ephemeral port): the API's port.
 *
 * It installs the fake provider network with `simulateAsyncVideoProvider`
 * in this process (only this process's `fetch` is faked), sets fake Runway
 * and xAI keys in its own environment, starts the runtime, and prints one
 * JSON ready line on stdout, with the API's URL and token (`apiUrl`,
 * `apiToken`) so a test can call it. SIGINT or SIGTERM stops it gracefully.
 *
 * The API's tokens are resolved as for `vibe runtime start`:
 * `VIBEFRAME_API_TOKEN` and `VIBEFRAME_API_APPROVAL_TOKEN` when set, else
 * the token files in the state directory. The ready line never carries the
 * approval token.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { writePolicy } from "../policy/policy.js";
import { startRuntime } from "../runtime/runtime.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider } from "./fake-provider-network.js";

const { values } = parseArgs({
  options: {
    "state-dir": { type: "string" },
    "request-log": { type: "string" },
    "gate-file": { type: "string" },
    "poll-interval": { type: "string" },
    "policy-file": { type: "string" },
    "api-allow-root": { type: "string", multiple: true },
    "api-port": { type: "string" },
  },
});

const stateDir = values["state-dir"] ?? process.env.VIBEFRAME_RUNTIME_DIR;
const requestLog = values["request-log"] ?? process.env.VIBE_FIXTURE_REQUEST_LOG;
const gateFile = values["gate-file"] ?? process.env.VIBE_FIXTURE_GATE_FILE;
const pollIntervalMs = Number(values["poll-interval"] ?? process.env.VIBE_FIXTURE_POLL_INTERVAL_MS ?? 50);
const policyFile = values["policy-file"] ?? process.env.VIBE_FIXTURE_POLICY_FILE;

if (!stateDir) {
  process.stderr.write("runtime-fixture: --state-dir is required\n");
  process.exit(2);
}

process.env.RUNWAY_API_SECRET = "fixture-runway-key";
process.env.XAI_API_KEY = "fixture-xai-key";

if (policyFile) {
  const written = writePolicy(stateDir, JSON.parse(readFileSync(policyFile, "utf-8")) as unknown);
  if (!written.ok) {
    process.stderr.write(`runtime-fixture: ${written.failure.error}\n`);
    process.exit(2);
  }
}

const net = createFakeProviderNetwork();
net.install();
simulateAsyncVideoProvider(net, {
  ...(requestLog ? { requestLog } : {}),
  ...(gateFile ? { gateFile } : {}),
});

if (requestLog) {
  appendFileSync(requestLog, `${JSON.stringify({ marker: "runtime-start", pid: process.pid, at: new Date().toISOString() })}\n`);
}

const runtime = await startRuntime({
  stateDir,
  pollIntervalMs,
  log: (message) => process.stderr.write(`[runtime-fixture] ${message}\n`),
  api: {
    allowedRoots: values["api-allow-root"] ?? [],
    ...(values["api-port"] !== undefined ? { port: Number(values["api-port"]) } : {}),
  },
});

process.stdout.write(
  `${JSON.stringify({
    pid: runtime.pid,
    port: runtime.port,
    stateDir: runtime.stateDir,
    recovery: runtime.recovery,
    apiUrl: runtime.api.url,
    apiToken: runtime.api.token,
  })}\n`,
);

const stop = () => {
  runtime
    .stop()
    .then(() => {
      net.uninstall();
      process.exit(0);
    })
    .catch((error: unknown) => {
      process.stderr.write(`[runtime-fixture] stop failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
