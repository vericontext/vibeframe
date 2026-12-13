#!/usr/bin/env node
/**
 * An example of a creative application using a VibeFrame runtime as its
 * execution backend over HTTP only: no VibeFrame package, no shared
 * filesystem. Inputs reach the runtime by upload and outputs come back by
 * download.
 *
 *   node client.mjs run            the whole flow, step by step
 *   node client.mjs leave          upload, submit (and approve), print the job id and exit while it runs
 *   node client.mjs collect        find the job by correlation id, wait for it, download it, print its receipt
 *   node client.mjs check-receipt <file>   run the receipt version check on a saved receipt and print its status
 *
 * Options (each also read from the environment variable in brackets):
 *
 *   --url <url>               the runtime's base URL (VIBEFRAME_RUNTIME_URL)
 *   --token <token>           its API token (VIBEFRAME_RUNTIME_TOKEN)
 *   --approval-token <token>  its approval token, to approve spend (VIBEFRAME_RUNTIME_APPROVAL_TOKEN)
 *   --correlation-id <id>     this application's correlation id (VIBEFRAME_CORRELATION_ID); run and leave make one when absent
 *   --provider <id>           the video provider to ask for (default grok)
 *   --project-ref <ref>       the external project reference sent as caller context
 *
 * It prints one line per step on stdout and writes downloads into the
 * current directory. On a failure it prints `<CODE>: <message>` on stderr
 * and exits 1 (2 for a usage error).
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { deflateSync } from "node:zlib";

import { ApiError, createApi } from "./api.mjs";
import { checkReceiptVersion, matchReceipt, outcomeSummary, outputOf, receiptSucceeded, requireSucceeded, unwrapReceipt } from "./receipt.mjs";

const APPLICATION = "eikonexus-integration-example";
const MODES = ["run", "leave", "collect", "check-receipt"];

const say = (step, text) => process.stdout.write(`${step}: ${text}\n`);

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.code = "USAGE_ERROR";
  }
}

// ── a small PNG, built in memory ───────────────────────────────────────────

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A width x height RGB gradient as PNG bytes: the reference frame this application uploads. */
function referencePng(width = 64, height = 36) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = Math.round((255 * x) / (width - 1));
      row[2 + x * 3] = Math.round((255 * y) / (height - 1));
      row[3 + x * 3] = 160;
    }
    rows.push(row);
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

// ── steps ──────────────────────────────────────────────────────────────────

const EXTENSIONS = { "video/mp4": "mp4", "video/quicktime": "mov", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

function settings(values) {
  const url = values.url ?? process.env.VIBEFRAME_RUNTIME_URL;
  const token = values.token ?? process.env.VIBEFRAME_RUNTIME_TOKEN;
  if (!url) throw new UsageError("Give the runtime's URL with --url or VIBEFRAME_RUNTIME_URL.");
  if (!token) throw new UsageError("Give the runtime's API token with --token or VIBEFRAME_RUNTIME_TOKEN.");
  return {
    api: createApi({ url, token }),
    approvalToken: values["approval-token"] ?? process.env.VIBEFRAME_RUNTIME_APPROVAL_TOKEN,
    correlationId: values["correlation-id"] ?? process.env.VIBEFRAME_CORRELATION_ID,
    provider: values.provider ?? "grok",
    projectRef: values["project-ref"] ?? "example-project/storyboard-1",
  };
}

async function discover(api) {
  const health = await api.request("GET", "/v1/health");
  say("health", `runtime ${health.runtimeId} version ${health.version} is ${health.status}`);
  const { capabilities } = await api.request("GET", "/v1/capabilities");
  return { runtimeId: health.runtimeId, capabilities };
}

/** Refuse a provider the runtime's capabilities do not list for video.generate. */
function checkOffered(capabilities, provider) {
  const video = capabilities.find((capability) => capability.operation === "video.generate");
  const offered = video ? video.providers.map((p) => p.id) : [];
  if (!offered.includes(provider)) {
    throw new ApiError("PROVIDER_NOT_OFFERED", `The runtime does not offer video.generate on ${provider} (it offers ${offered.join(", ") || "nothing"}).`);
  }
  say("capabilities", `video.generate is offered on ${offered.join(", ")}; asking for ${provider}`);
}

/** The video.generate request: image-to-video when `image` names an uploaded artifact. */
function videoRequest(provider, image) {
  return { operation: "video.generate", params: { provider, prompt: "the reference frame slowly comes alive", duration: 5, ...(image ? { image } : {}) } };
}

async function upload(api) {
  const png = referencePng();
  const { artifact } = await api.request("POST", "/v1/artifacts", { bytes: png, contentType: "image/png" });
  say("upload", `reference image ${artifact.sha256} (${artifact.bytes} bytes, ${artifact.mimeType})`);
  return artifact;
}

async function submit(api, request, caller, label = "submit") {
  const { job } = await api.request("POST", "/v1/jobs", { body: { ...request, caller } });
  say(label, `job ${job.id} is ${job.state}, correlation id ${job.caller.correlationId}`);
  return job;
}

async function approve(api, approvalToken, jobId) {
  if (!approvalToken) {
    throw new ApiError("APPROVAL_TOKEN_MISSING", `Job ${jobId} waits for approval; give the approval token with --approval-token or VIBEFRAME_RUNTIME_APPROVAL_TOKEN.`);
  }
  const { job } = await api.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/approve`, { body: {}, bearer: approvalToken });
  say("approve", `job ${jobId} approved over HTTP, now ${job.state}`);
}

/**
 * Follow a job to its end. With `approve`, approve it once when it waits
 * for approval; with `waiting` (the job waits for approval right now and
 * this client cannot approve it), say so once.
 */
async function followJob(api, jobId, options = {}) {
  let approved = false;
  if (options.waiting) say("wait", `job ${jobId} waits for approval; someone with the approval token has to approve it`);
  const result = await api.follow(jobId, {
    ...(options.dropAfter ? { dropAfter: options.dropAfter } : {}),
    async onEvent(event) {
      say("event", `job ${jobId} #${event.seq} ${event.type} -> ${event.state ?? "-"}`);
      if (event.state === "waiting_approval" && options.approve && !approved) {
        approved = true;
        await approve(api, options.approvalToken, jobId);
      }
    },
    onResume(seq) {
      say("resume", `the event stream of job ${jobId} ended before the job did; reconnected with Last-Event-ID ${seq}`);
    },
  });
  say("follow", `job ${jobId} ended ${result.state}`);
  return result.state;
}

async function receiptOf(api, jobId) {
  const { receipt: wrapped } = await api.request("GET", `/v1/jobs/${encodeURIComponent(jobId)}/receipt`);
  const receipt = unwrapReceipt(wrapped);
  const version = checkReceiptVersion(receipt);
  say("receipt", `${receipt.executionId} for job ${jobId}: schemaVersion ${version}, ${receipt.status}, ${receipt.provider}/${receipt.model}, $${receipt.cost.usd} (${receipt.cost.basis})`);
  const outcome = outcomeSummary(receipt);
  if (outcome) say("outcome", outcome);
  // A partial receipt (whole output that misses its outcome contract) is not a success, any more than a failed one.
  requireSucceeded(receipt);
  return receipt;
}

async function downloadOutput(api, jobId, receipt) {
  const output = outputOf(receipt);
  const file = join(process.cwd(), `${jobId}.${EXTENSIONS[output.mimeType] ?? "bin"}`);
  const got = await api.download(output.hash.value, file);
  say("download", `${file} sha256 ${got.sha256} (${got.bytes} bytes) matches the receipt's output`);
  return got;
}

function correlate(receipt, correlationId, runtimeId) {
  matchReceipt(receipt, { correlationId, runtimeId });
  say("correlate", `receipt ${receipt.executionId} carries correlation id ${correlationId} and runtime ${runtimeId}`);
}

async function requireCompleted(api, jobId, state) {
  if (state === "completed") return;
  const { job } = await api.request("GET", `/v1/jobs/${encodeURIComponent(jobId)}`);
  const why = job.error ? `: ${job.error.code ?? ""} ${job.error.message ?? ""}`.trimEnd() : "";
  throw new ApiError("JOB_NOT_COMPLETED", `Job ${jobId} ended ${state}${why}.`);
}

// ── modes ──────────────────────────────────────────────────────────────────

async function run(values) {
  const { api, approvalToken, provider, projectRef, ...given } = settings(values);
  const correlationId = given.correlationId ?? `corr-${randomUUID()}`;
  const caller = { application: APPLICATION, correlationId, externalProjectRef: projectRef };

  const { runtimeId, capabilities } = await discover(api);
  checkOffered(capabilities, provider);
  const { estimate } = await api.request("POST", "/v1/operations/estimate", { body: videoRequest(provider) });
  if (estimate.refusal) throw new ApiError(estimate.refusal.code, estimate.refusal.error);
  const usd = estimate.estimate.usd !== undefined ? `$${estimate.estimate.usd}` : "an unknown cost";
  say("estimate", `${estimate.operation} on ${estimate.provider}/${estimate.model}: ${usd} (${estimate.estimate.status}), policy ${estimate.decision ? estimate.decision.outcome : "none"}`);

  const reference = await upload(api);
  const request = videoRequest(provider, reference.path);
  const job = await submit(api, request, caller);
  // Drop the stream once right after the approval, to show a resumed stream misses nothing.
  const state = await followJob(api, job.id, { approve: true, approvalToken, dropAfter: (event) => event.type === "approved" });
  await requireCompleted(api, job.id, state);

  const second = await submit(api, request, { ...caller, externalProjectRef: `${projectRef}/discarded` }, "submit-second");
  const cancelled = await cancel(api, second.id);

  const receipt = await receiptOf(api, job.id);
  await downloadOutput(api, job.id, receipt);
  correlate(receipt, correlationId, runtimeId);
  say("done", `job ${job.id} completed and verified; job ${second.id} ${cancelled ? "cancelled" : "could not be cancelled"}`);
}

/**
 * Cancel a job and follow it to its end; true when it ended cancelled.
 * Whether a job can be cancelled depends on its state: one waiting for
 * approval or for a remote provider can, one the runtime is already
 * running on its own machine (the free mock provider starts at once) is
 * refused with JOB_NOT_CANCELLABLE. That refusal is reported, not treated
 * as a failure of the flow.
 */
async function cancel(api, jobId) {
  try {
    const { job: cancelling } = await api.request("POST", `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { body: {} });
    say("cancel", `job ${jobId} asked to cancel, now ${cancelling.state}`);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "JOB_NOT_CANCELLABLE") throw error;
    say("cancel", `job ${jobId} was refused: ${error.message} It is followed to its end instead.`);
    const ended = await followJob(api, jobId);
    say("not-cancelled", `job ${jobId} ended ${ended}`);
    return false;
  }
  const ended = await followJob(api, jobId);
  if (ended !== "cancelled") throw new ApiError("JOB_NOT_CANCELLED", `Job ${jobId} ended ${ended}, not cancelled.`);
  say("cancelled", `job ${jobId} is cancelled`);
  return true;
}

async function leave(values) {
  const { api, approvalToken, provider, projectRef, ...given } = settings(values);
  const correlationId = given.correlationId ?? `corr-${randomUUID()}`;
  const { capabilities } = await discover(api);
  checkOffered(capabilities, provider);
  const reference = await upload(api);
  const job = await submit(api, videoRequest(provider, reference.path), { application: APPLICATION, correlationId, externalProjectRef: projectRef });
  if (job.state === "waiting_approval" && approvalToken) await approve(api, approvalToken, job.id);
  say("job", job.id);
  say("leave", `exiting while job ${job.id} runs; collect it later with: node client.mjs collect --correlation-id ${correlationId}`);
}

async function collect(values) {
  const { api, correlationId } = settings(values);
  if (!correlationId) throw new UsageError("collect needs the correlation id: --correlation-id or VIBEFRAME_CORRELATION_ID.");
  const { runtimeId } = await discover(api);
  const jobs = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ correlationId, ...(cursor ? { cursor } : {}) });
    const page = await api.request("GET", `/v1/jobs?${query}`);
    jobs.push(...page.jobs);
    cursor = page.nextCursor;
  } while (cursor);
  const job = [...jobs].reverse().find((candidate) => candidate.state !== "cancelled");
  if (!job) throw new ApiError("JOB_NOT_FOUND", `No job that is not cancelled has correlation id ${correlationId} (${jobs.length} listed).`);
  say("found", `job ${job.id} (${job.state}) by correlation id ${correlationId}, ${jobs.length} job(s) listed`);

  const state = await followJob(api, job.id, { waiting: job.state === "waiting_approval" });
  await requireCompleted(api, job.id, state);
  const receipt = await receiptOf(api, job.id);
  await downloadOutput(api, job.id, receipt);
  correlate(receipt, correlationId, runtimeId);
  say("receipt-json", JSON.stringify(receipt));
}

async function checkReceiptFile(file) {
  if (!file) throw new UsageError("check-receipt needs the receipt file: node client.mjs check-receipt <file>.");
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, "utf-8"));
  } catch (error) {
    throw new ApiError("RECEIPT_INVALID", `Cannot read ${file} as JSON: ${error instanceof Error ? error.message : String(error)}.`);
  }
  const receipt = unwrapReceipt(parsed);
  const version = checkReceiptVersion(receipt);
  say("check-receipt", `${file} has schemaVersion ${version}, which this client supports`);
  say("status", `${receipt.status}, ${receiptSucceeded(receipt) ? "a success" : "not a success"}`);
  const outcome = outcomeSummary(receipt);
  if (outcome) say("outcome", outcome);
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        url: { type: "string" },
        token: { type: "string" },
        "approval-token": { type: "string" },
        "correlation-id": { type: "string" },
        provider: { type: "string" },
        "project-ref": { type: "string" },
      },
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const [mode, ...rest] = positionals;
  if (!MODES.includes(mode)) throw new UsageError(`Give a mode: ${MODES.join(", ")}.`);
  if (mode === "run") return run(values);
  if (mode === "leave") return leave(values);
  if (mode === "collect") return collect(values);
  return checkReceiptFile(rest[0]);
}

main().then(
  () => {
    process.exitCode = 0;
  },
  (error) => {
    const code = error && typeof error.code === "string" ? error.code : "CLIENT_FAILED";
    process.stderr.write(`${code}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = code === "USAGE_ERROR" ? 2 : 1;
  },
);
