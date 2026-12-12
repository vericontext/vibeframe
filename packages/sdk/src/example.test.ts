/**
 * The SDK example end to end, as separate OS processes: a runtime from the
 * built CLI on a scratch state directory, and `examples/generate-image.mjs`
 * run on its own with the runtime's URL and token in its environment. It
 * imports the SDK as `@vibeframe/sdk` (the package's self-reference, so the
 * built `dist`), exits 0, prints a completed `image.generate` receipt, and
 * the image it downloaded hashes to the receipt's output artifact.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Receipt } from "./index.js";
import { runNode, sandbox, SDK_ROOT, startRuntime, stopAll } from "./testing/runtime.js";

afterEach(stopAll);

const EXAMPLE = join("examples", "generate-image.mjs");

describe("examples/generate-image.mjs", () => {
  it("generates an image on the mock provider, downloads it and prints the completed receipt", async () => {
    expect(existsSync(join(SDK_ROOT, "dist", "index.js")), "build the SDK first (pnpm build)").toBe(true);
    const box = sandbox("vibe-sdk-example-");
    const runtime = await startRuntime(box);
    const out = join(box.root, "out.png");

    const run = await runNode([EXAMPLE, out], {
      cwd: SDK_ROOT,
      env: { PATH: box.env.PATH, HOME: box.root, VIBEFRAME_RUNTIME_URL: runtime.apiUrl, VIBEFRAME_RUNTIME_TOKEN: runtime.apiToken },
      timeoutMs: 60_000,
    });
    expect(run.code, run.stderr).toBe(0);

    const receipt = JSON.parse(run.stdout) as Receipt;
    expect(receipt).toMatchObject({ operation: "image.generate", status: "completed", provider: "mock" });
    expect(receipt.outputs).toHaveLength(1);
    const [output] = receipt.outputs;
    expect(output).toMatchObject({ role: "output", mimeType: "image/png", width: 640, height: 360 });
    expect(createHash("sha256").update(readFileSync(out)).digest("hex")).toBe(output.hash.value);
  });

  it("exits non-zero with the error code when the token is wrong", async () => {
    const box = sandbox("vibe-sdk-example-");
    const runtime = await startRuntime(box);
    const run = await runNode([EXAMPLE, join(box.root, "out.png")], {
      cwd: SDK_ROOT,
      env: { PATH: box.env.PATH, HOME: box.root, VIBEFRAME_RUNTIME_URL: runtime.apiUrl, VIBEFRAME_RUNTIME_TOKEN: "not-the-token-0123456789abcdef" },
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/^RUNTIME_UNAUTHORIZED: /);
    expect(run.stdout).toBe("");
    expect(existsSync(join(box.root, "out.png"))).toBe(false);
  });
});
