#!/usr/bin/env node
/**
 * Generate an image on a running VibeFrame runtime with the SDK.
 *
 *   VIBEFRAME_RUNTIME_URL=http://127.0.0.1:8787 \
 *   VIBEFRAME_RUNTIME_TOKEN=<token> \
 *   node examples/generate-image.mjs out.png
 *
 * It submits `image.generate` on the mock provider (free, no key, no
 * network), waits for the job, downloads its image to the given file, and
 * prints the receipt as JSON on stdout. On a failure it prints the error
 * code and message on stderr and exits 1.
 */

import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { createClient, VibeFrameApiError } from "@vibeframe/sdk";

async function main() {
  const baseUrl = process.env.VIBEFRAME_RUNTIME_URL;
  const token = process.env.VIBEFRAME_RUNTIME_TOKEN;
  const outFile = process.argv[2];
  if (!baseUrl || !outFile) {
    process.stderr.write("usage: VIBEFRAME_RUNTIME_URL=<url> VIBEFRAME_RUNTIME_TOKEN=<token> node examples/generate-image.mjs <output file>\n");
    return 2;
  }

  const client = createClient({ baseUrl, token });
  const { job } = await client.jobs.submit({
    operation: "image.generate",
    params: { provider: "mock", prompt: "a paper boat on a still lake at dawn", width: 640, height: 360, output: "example.png" },
  });
  const done = await client.jobs.wait(job.id, { timeoutMs: 120_000 });
  if (done.state !== "completed") {
    process.stderr.write(`${done.error?.code ?? "JOB_NOT_COMPLETED"}: job ${done.id} ended ${done.state}${done.error ? `: ${done.error.message}` : ""}\n`);
    return 1;
  }

  const [artifact] = done.artifacts;
  const download = await client.artifacts.download(artifact.hash.value);
  await pipeline(Readable.fromWeb(download.body), createWriteStream(outFile));

  const receipt = await client.receipts.forJob(done.id);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    if (error instanceof VibeFrameApiError) process.stderr.write(`${error.code}: ${error.message}\n`);
    else process.stderr.write(`EXAMPLE_FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
