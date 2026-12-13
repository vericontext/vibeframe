/**
 * The CLI's fake provider network: the shared harness from
 * `@vibeframe/ai-providers/testing` plus default happy-path routes for the
 * providers a project build uses, and a simulated asynchronous video
 * provider for durable job tests (`simulateAsyncVideoProvider`).
 */

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

import {
  FAKE_MP3,
  FAKE_MP4,
  FAKE_PNG,
  FakeProviderNetwork,
  bytesResponse,
  geminiAudioResponse,
  jsonResponse,
} from "@vibeframe/ai-providers/testing";

export * from "@vibeframe/ai-providers/testing";

/**
 * A Scribe (`POST /v1/speech-to-text`) reply: two sentences, a filler word,
 * and the spacing tokens between words. "Um, so the paper boat drifts. It
 * floats away."
 */
export const FAKE_SCRIBE_TRANSCRIPT = {
  language_code: "eng",
  language_probability: 0.98,
  text: "Um, so the paper boat drifts. It floats away.",
  // What Scribe bills: the length of the upload, past the last word.
  audio_duration_secs: 4.2,
  words: [
    ["Um,", 0.0, 0.3],
    ["so", 0.4, 0.6],
    ["the", 0.65, 0.8],
    ["paper", 0.85, 1.2],
    ["boat", 1.25, 1.5],
    ["drifts.", 1.55, 2.0],
    ["It", 2.6, 2.75],
    ["floats", 2.8, 3.2],
    ["away.", 3.25, 3.7],
  ].flatMap(([text, start, end], i, all) => {
    const token = { text, type: "word", start, end, speaker_id: "speaker_0", logprob: -0.05 };
    const next = all[i + 1];
    return next ? [token, { text: " ", type: "spacing", start: end, end: next[1], speaker_id: "speaker_0", logprob: 0 }] : [token];
  }),
};

/** A Whisper (`POST /v1/audio/transcriptions`, verbose_json) reply for the same speech. */
export const FAKE_WHISPER_TRANSCRIPT = {
  text: "Um, so the paper boat drifts. It floats away.",
  language: "english",
  duration: 4.2,
  segments: [
    { id: 0, start: 0, end: 2.0, text: " Um, so the paper boat drifts." },
    { id: 1, start: 2.6, end: 3.7, text: " It floats away." },
  ],
  words: [
    { word: "Um", start: 0.0, end: 0.3 },
    { word: "so", start: 0.4, end: 0.6 },
    { word: "the", start: 0.65, end: 0.8 },
    { word: "paper", start: 0.85, end: 1.2 },
    { word: "boat", start: 1.25, end: 1.5 },
    { word: "drifts", start: 1.55, end: 2.0 },
    { word: "It", start: 2.6, end: 2.75 },
    { word: "floats", start: 2.8, end: 3.2 },
    { word: "away", start: 3.25, end: 3.7 },
  ],
};

/** What a fake Runway task reports it charged, in credits (1 credit = $0.01); deliberately not a list price. */
export const FAKE_RUNWAY_CREDITS = 73;

/** What a fake Grok job reports it charged, in ticks of 1e-10 USD ($0.8125); deliberately not a list price. */
export const FAKE_GROK_TICKS = 8_125_000_000;

/** Kling's API host (both API generations). */
export const KLING_HOST = "api-singapore.klingai.com";

/** A Kling success envelope: service code 0 around `data`. */
export function klingResponse(data: unknown): Response {
  return jsonResponse({ code: 0, message: "SUCCEED", request_id: "fake", data });
}

/**
 * Default happy-path routes for the providers a project build uses:
 * ElevenLabs (narration, music, Scribe transcription), Gemini narration
 * and images, OpenAI images and Whisper transcription, Grok images, ImgBB
 * uploads, fal (Seedance queue protocol and storage uploads), Runway and
 * Kling (both Kling API generations: submit and polling), and a CDN for
 * media downloads.
 */
export function createFakeProviderNetwork(): FakeProviderNetwork {
  const net = new FakeProviderNetwork();
  let falRequests = 0;
  let runwayTasks = 0;
  let grokRequests = 0;
  let klingTasks = 0;
  return net
    .on("GET", "fake.media", /.*/, (req) =>
      req.path.endsWith(".png") ? bytesResponse(FAKE_PNG, "image/png") : bytesResponse(FAKE_MP4, "video/mp4")
    )
    .on("POST", "api.elevenlabs.io", /^\/v1\/text-to-speech\//, () => bytesResponse(FAKE_MP3, "audio/mpeg"))
    .on("POST", "api.elevenlabs.io", /^\/v1\/music/, () => bytesResponse(FAKE_MP3, "audio/mpeg"))
    .on("POST", "api.elevenlabs.io", /^\/v1\/sound-generation$/, () => bytesResponse(FAKE_MP3, "audio/mpeg"))
    .on("POST", "api.elevenlabs.io", /^\/v1\/speech-to-text$/, () => jsonResponse(FAKE_SCRIBE_TRANSCRIPT))
    .on("POST", "api.openai.com", /^\/v1\/audio\/transcriptions$/, () => jsonResponse(FAKE_WHISPER_TRANSCRIPT))
    // Gemini TTS; other Interactions requests (Omni video) need their own route.
    .on("POST", "generativelanguage.googleapis.com", /^\/v1beta\/interactions$/, (req) => {
      const format = (req.body as { response_format?: { type?: string } } | undefined)?.response_format;
      if (format?.type !== "audio") throw new Error("FakeProviderNetwork: no default route for this Gemini interaction");
      return geminiAudioResponse();
    })
    .on("POST", "api.openai.com", /^\/v1\/images\/(generations|edits)$/, () =>
      jsonResponse({ data: [{ b64_json: FAKE_PNG.toString("base64") }] })
    )
    // Gemini images; other generateContent requests (text, analysis) need their own route.
    .on("POST", "generativelanguage.googleapis.com", /^\/v1beta\/models\/[^/]+:generateContent$/, (req) => {
      const modalities = (req.body as { generationConfig?: { responseModalities?: string[] } } | undefined)?.generationConfig?.responseModalities;
      if (!modalities?.includes("IMAGE")) throw new Error("FakeProviderNetwork: no default route for this Gemini generateContent request");
      return jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: FAKE_PNG.toString("base64") } }] } }] });
    })
    .on("POST", "api.x.ai", /^\/v1\/images\/(generations|edits)$/, () =>
      jsonResponse({ data: [{ b64_json: FAKE_PNG.toString("base64") }] })
    )
    .on("POST", "api.imgbb.com", /^\/1\/upload$/, () =>
      jsonResponse({ success: true, data: { url: "https://fake.media/upload.png" } })
    )
    .on("POST", "queue.fal.run", /.*/, () => jsonResponse({ request_id: `fal-${++falRequests}` }))
    .on("GET", "queue.fal.run", /\/requests\/[^/]+\/status$/, () => jsonResponse({ status: "COMPLETED" }))
    // fal's client reads the request id of a result from this header.
    .on("GET", "queue.fal.run", /\/requests\/[^/]+$/, (req) =>
      jsonResponse({ video: { url: "https://fake.media/seedance.mp4" } }, 200, {
        "x-fal-request-id": req.path.split("/").at(-1) ?? "",
      })
    )
    // fal storage: local frames are uploaded before a Seedance submit.
    .on("POST", "rest.fal.ai", /^\/storage\/upload\/initiate$/, () =>
      jsonResponse({ upload_url: "https://fake.media/fal-upload", file_url: "https://fake.media/fal-frame.png" })
    )
    .on("PUT", "fake.media", /^\/fal-upload$/, () => new Response(null, { status: 200 }))
    // Kling legacy API: `/v1/videos/{type}` tasks, `succeed` on the first poll.
    .on("POST", KLING_HOST, /^\/v1\/videos\/(text2video|image2video)$/, () =>
      klingResponse({ task_id: `kling-${++klingTasks}`, task_status: "submitted" })
    )
    .on("GET", KLING_HOST, /^\/v1\/videos\/(text2video|image2video)\/[^/]+$/, (req) =>
      klingResponse({
        task_id: req.path.split("/").at(-1),
        task_status: "succeed",
        task_result: { videos: [{ id: "kling-video", url: "https://fake.media/kling.mp4", duration: "5" }] },
      })
    )
    // Kling new API (4.0, 3.0 Turbo): model in the path, `succeeded` on the first `/tasks` poll.
    .on("POST", KLING_HOST, /^\/(text|image)-to-video\/kling-[\w.-]+$/, () =>
      klingResponse({ id: `kling-${++klingTasks}`, status: "submitted" })
    )
    .on("GET", KLING_HOST, /^\/tasks$/, (req) =>
      klingResponse(
        (new URL(req.url).searchParams.get("task_ids") ?? "").split(",").map((id) => ({
          id,
          status: "succeeded",
          outputs: [{ type: "video", id: `${id}-video`, url: "https://fake.media/kling.mp4", duration: "5" }],
        }))
      )
    )
    .on("POST", "api.dev.runwayml.com", /^\/v1\/(image|text)_to_video$/, () =>
      jsonResponse({ id: `runway-${++runwayTasks}` })
    )
    .on("GET", "api.dev.runwayml.com", /^\/v1\/tasks\/[^/]+$/, (req) =>
      jsonResponse({
        id: req.path.split("/").at(-1),
        status: "SUCCEEDED",
        output: ["https://fake.media/runway.mp4"],
        cost: { credits: FAKE_RUNWAY_CREDITS },
      })
    )
    .on("POST", "api.x.ai", /^\/v1\/videos\/(generations|edits|extensions)$/, () =>
      jsonResponse({ request_id: `grok-${++grokRequests}` })
    )
    .on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, () =>
      jsonResponse({
        status: "done",
        model: "grok-imagine-video-1.5",
        video: { url: "https://fake.media/grok.mp4", duration: 5 },
        usage: { cost_in_usd_ticks: FAKE_GROK_TICKS },
      })
    );
}

// ── simulated asynchronous video provider ───────────────────────────────────

/** The catalog providers the simulation takes over: Runway has a cancel API, Grok has none. */
export const SIMULATED_VIDEO_PROVIDERS = ["runway", "grok"] as const;
export type SimulatedVideoProvider = (typeof SIMULATED_VIDEO_PROVIDERS)[number];

/** What one provider was sent, by kind of request. */
export interface SimulatedRequestCounts {
  submits: number;
  polls: number;
  cancels: number;
  downloads: number;
}

export type SimulatedRequestKind = "submit" | "poll" | "cancel" | "download";

/** One line of the request log. */
export interface SimulatedRequestLogEntry {
  provider: SimulatedVideoProvider;
  kind: SimulatedRequestKind;
  method: string;
  path: string;
  /** The provider job the request is about; absent on a submit, which has none yet. */
  jobId?: string;
  /** A submit's request body as the provider received it (the prompt and the generation parameters). */
  body?: unknown;
  at: string;
}

/** How the simulation answers one submit (see `SimulateAsyncVideoOptions.submit`). */
export type SimulatedSubmit = "accept" | "timeout-after-accept" | "network-error-after-accept" | "rate-limited" | "invalid-request" | "auth";

export interface SimulateAsyncVideoOptions {
  /** Polls a job answers "running" before it completes (once released). Default 1. */
  pollsUntilDone?: number;
  /** Hold every job running until `release()` is called. */
  held?: boolean;
  /** Hold every job running until this file exists, so another process can release it. */
  gateFile?: string;
  /**
   * `accept` answers with a job id. `timeout-after-accept` records the
   * submit as received and then fails it with an Error named
   * `TimeoutError`, as a request that timed out after the provider took it.
   * `network-error-after-accept` does the same with a plain network error,
   * which `providerRequest` would otherwise retry. `rate-limited` answers
   * 429 (a retryable `rate-limit` refusal) and `invalid-request` answers
   * 400 (a non-retryable `invalid-request` refusal); both are recorded as
   * submits and start no job. `auth` answers 401 (a non-retryable `auth`
   * refusal, as a key the provider does not accept) the same way.
   */
  submit?: SimulatedSubmit;
  /**
   * How each submit is answered, in the order the submits arrive (across
   * both providers): the first submit takes the first entry, and so on.
   * Past the end of the list, `submit` applies.
   */
  submits?: SimulatedSubmit[];
  /**
   * The bytes a finished job serves: a real encoded clip of a chosen
   * length, or corrupt bytes. Default: FAKE_MP4.
   */
  video?: Buffer;
  /**
   * The bytes each accepted job serves, in the order the jobs were
   * accepted (across both providers); past the end of the list, the last
   * entry. Takes precedence over `video`.
   */
  videos?: Buffer[];
  /** `ok` cancels the job (Runway `DELETE` answers 204); `refuse` answers 400 and the job keeps running. */
  cancel?: "ok" | "refuse";
  /**
   * `ok` serves the video with its Content-Length and sha-256 `Repr-Digest`.
   * `truncated` serves half of it under the full Content-Length.
   * `corrupt-digest` serves all of it under a digest that does not match.
   */
  download?: "ok" | "truncated" | "corrupt-digest";
  /**
   * How a released job ends: `done` (default) finishes with a video;
   * `failed` reports the job failed (Runway `FAILED`, Grok `failed`) with
   * no video and no charge.
   */
  outcome?: "done" | "failed";
  /**
   * The first N jobs submitted to a provider end as `outcome: "failed"`
   * does, whatever `outcome` says; later jobs end as `outcome` says.
   */
  failFirst?: Partial<Record<SimulatedVideoProvider, number>>;
  /**
   * False: a finished job reports no charge (no Runway `cost`, no Grok
   * `usage`), as a provider that does not report what it billed. Default
   * true.
   */
  reportUsage?: boolean;
  /**
   * Append every request to this file as one JSON line
   * (`SimulatedRequestLogEntry`), written synchronously, so the counts
   * survive a SIGKILL of the process hosting the network.
   */
  requestLog?: string;
}

export interface SimulatedAsyncVideo {
  /** Requests each provider received in this process. */
  counts: Record<SimulatedVideoProvider, SimulatedRequestCounts>;
  /** The bytes a finished job serves by default (`video`, else FAKE_MP4), and their sha-256 (hex). */
  video: Buffer;
  sha256: string;
  /** The body of every submit each provider received, in order, refused ones included. */
  submitBodies: Array<{ provider: SimulatedVideoProvider; body: unknown }>;
  /** Let held jobs complete. */
  release(): void;
}

const zeroCounts = (): SimulatedRequestCounts => ({ submits: 0, polls: 0, cancels: 0, downloads: 0 });

const COUNT_OF: Record<SimulatedRequestKind, keyof SimulatedRequestCounts> = {
  submit: "submits",
  poll: "polls",
  cancel: "cancels",
  download: "downloads",
};

/** Per-provider request counts from a request log file; zeros when it does not exist. Marker lines (a runtime fixture's start) are skipped. */
export function countRequestLog(path: string): Record<SimulatedVideoProvider, SimulatedRequestCounts> {
  const counts = { runway: zeroCounts(), grok: zeroCounts() };
  if (!existsSync(path)) return counts;
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as SimulatedRequestLogEntry | { marker: string };
    if ("marker" in entry) continue;
    counts[entry.provider][COUNT_OF[entry.kind]] += 1;
  }
  return counts;
}

function sha256Of(bytes: Buffer): Buffer {
  return createHash("sha256").update(bytes).digest();
}

/**
 * Take over the routes of two catalog video providers on `net` with a
 * controllable asynchronous job lifecycle: Runway (`POST` submit, `GET`
 * task, `DELETE` task, so it can cancel) and Grok (`POST` submit, `GET`
 * video, no cancel API). The real provider classes run against it through
 * `createVideoGenerator`. A finished job serves its video from
 * `https://fake.media/sim/<provider>/<job id>.mp4`.
 *
 * Job ids carry a random part, so a runtime restarted on a fresh network
 * never mistakes a new job for an old one. Poll counts are per job and per
 * network: a job polled from a new process starts counting again.
 */
export function simulateAsyncVideoProvider(net: FakeProviderNetwork, options: SimulateAsyncVideoOptions = {}): SimulatedAsyncVideo {
  const pollsUntilDone = options.pollsUntilDone ?? 1;
  const failed = options.outcome === "failed";
  const reportUsage = options.reportUsage !== false;
  const counts = { runway: zeroCounts(), grok: zeroCounts() };
  const polled = new Map<string, number>();
  const cancelled = new Set<string>();
  /** Jobs that end failed because of `failFirst`, and how many jobs each provider accepted. */
  const failing = new Set<string>();
  const accepted = { runway: 0, grok: 0 };
  let released = !options.held;
  const video = options.video ?? FAKE_MP4;
  const digest = sha256Of(video);
  /** The bytes each accepted job serves. */
  const served = new Map<string, Buffer>();
  const submitBodies: Array<{ provider: SimulatedVideoProvider; body: unknown }> = [];
  let submitted = 0;
  let received = 0;

  const record = (provider: SimulatedVideoProvider, kind: SimulatedRequestKind, req: { method: string; path: string; body?: unknown }, jobId?: string) => {
    counts[provider][COUNT_OF[kind]] += 1;
    if (options.requestLog) {
      const entry: SimulatedRequestLogEntry = {
        provider,
        kind,
        method: req.method,
        path: req.path,
        ...(jobId ? { jobId } : {}),
        ...(kind === "submit" && req.body !== undefined ? { body: req.body } : {}),
        at: new Date().toISOString(),
      };
      appendFileSync(options.requestLog, `${JSON.stringify(entry)}\n`);
    }
  };

  /** A submit: the new job's id, or the refusal to answer with. */
  const submit = (provider: SimulatedVideoProvider, req: { method: string; path: string; body?: unknown }): string | Response => {
    record(provider, "submit", req);
    submitBodies.push({ provider, body: req.body });
    const answer = options.submits?.[received++] ?? options.submit;
    if (answer === "timeout-after-accept") {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    }
    if (answer === "network-error-after-accept") throw new TypeError("fetch failed: socket hang up");
    if (answer === "rate-limited") return jsonResponse({ error: "Rate limit exceeded: too many requests." }, 429);
    if (answer === "invalid-request") return jsonResponse({ error: "The request is not valid for this model." }, 400);
    if (answer === "auth") return jsonResponse({ error: "Incorrect API key provided." }, 401);
    const id = `sim-${provider}-${++submitted}-${randomBytes(4).toString("hex")}`;
    served.set(id, options.videos?.[Math.min(submitted, options.videos.length) - 1] ?? video);
    accepted[provider] += 1;
    if (accepted[provider] <= (options.failFirst?.[provider] ?? 0)) failing.add(id);
    return id;
  };
  const failsAt = (id: string) => failed || failing.has(id);

  /** Where a polled job stands: cancelled, still running, or done. */
  const advance = (jobId: string): "cancelled" | "running" | "done" => {
    if (cancelled.has(jobId)) return "cancelled";
    const polls = (polled.get(jobId) ?? 0) + 1;
    polled.set(jobId, polls);
    const open = released && (!options.gateFile || existsSync(options.gateFile));
    return open && polls > pollsUntilDone ? "done" : "running";
  };

  const videoUrl = (provider: SimulatedVideoProvider, jobId: string) => `https://fake.media/sim/${provider}/${jobId}.mp4`;

  net
    .on("POST", "api.dev.runwayml.com", /^\/v1\/(image|text)_to_video$/, (req) => {
      const id = submit("runway", req);
      return typeof id === "string" ? jsonResponse({ id }) : id;
    })
    .on("GET", "api.dev.runwayml.com", /^\/v1\/tasks\/[^/]+$/, (req) => {
      const id = req.path.split("/").at(-1) ?? "";
      record("runway", "poll", req, id);
      const state = advance(id);
      if (state === "cancelled") return jsonResponse({ id, status: "CANCELLED" });
      if (state === "running") return jsonResponse({ id, status: "RUNNING", progress: 0.5 });
      if (failsAt(id)) return jsonResponse({ id, status: "FAILED", failure: "The simulated generation failed." });
      return jsonResponse({ id, status: "SUCCEEDED", output: [videoUrl("runway", id)], ...(reportUsage ? { cost: { credits: FAKE_RUNWAY_CREDITS } } : {}) });
    })
    .on("DELETE", "api.dev.runwayml.com", /^\/v1\/tasks\/[^/]+$/, (req) => {
      const id = req.path.split("/").at(-1) ?? "";
      record("runway", "cancel", req, id);
      if (options.cancel === "refuse") return jsonResponse({ error: "Task cannot be cancelled." }, 400);
      cancelled.add(id);
      return new Response(null, { status: 204 });
    })
    .on("POST", "api.x.ai", /^\/v1\/videos\/generations$/, (req) => {
      const id = submit("grok", req);
      return typeof id === "string" ? jsonResponse({ request_id: id }) : id;
    })
    .on("GET", "api.x.ai", /^\/v1\/videos\/[^/]+$/, (req) => {
      const id = req.path.split("/").at(-1) ?? "";
      record("grok", "poll", req, id);
      if (advance(id) !== "done") return jsonResponse({ status: "pending", progress: 50 });
      if (failsAt(id)) return jsonResponse({ status: "failed", error: { code: "generation_failed", message: "The simulated generation failed." } });
      return jsonResponse({ status: "done", video: { url: videoUrl("grok", id), duration: 5 }, ...(reportUsage ? { usage: { cost_in_usd_ticks: FAKE_GROK_TICKS } } : {}) });
    })
    .on("GET", "fake.media", /^\/sim\/(runway|grok)\/[^/]+\.mp4$/, (req) => {
      const [, , provider, file] = req.path.split("/");
      const jobId = file.replace(/\.mp4$/, "");
      record(provider as SimulatedVideoProvider, "download", req, jobId);
      const bytes = served.get(jobId) ?? video;
      const body = options.download === "truncated" ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes;
      const declared = options.download === "corrupt-digest" ? sha256Of(Buffer.concat([bytes, Buffer.from("corrupt")])) : sha256Of(bytes);
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          "content-type": "video/mp4",
          "content-length": String(bytes.length),
          "repr-digest": `sha-256=:${declared.toString("base64")}:`,
        },
      });
    });

  return {
    counts,
    video,
    sha256: digest.toString("hex"),
    submitBodies,
    release: () => {
      released = true;
    },
  };
}
