/**
 * A typed client for the VibeFrame runtime's HTTP execution API.
 *
 * It uses the platform's `fetch` and web streams only, sends the runtime's
 * bearer token (the approval token for `jobs.approve`, the API token for
 * everything else) and `VibeFrame-Schema-Version: 1` on every request, and
 * throws a `VibeFrameApiError` for every non-2xx answer. It decides
 * nothing itself: policy, budget, approval and path rules are the
 * runtime's, and their refusals come back as they are.
 *
 * `jobs.subscribe` follows a job's Server-Sent Events. When the stream
 * drops before the job is terminal it reconnects with the last seq it
 * yielded (`Last-Event-ID`), a bounded number of times with a short
 * backoff, and never yields a seq twice. `jobs.wait` follows the same
 * stream and reads the job with `jobs.get` before and after it, so it
 * resolves with the final job even when the stream cannot be kept open.
 */

import { errorFromResponse, VibeFrameApiError } from "./errors.js";
import { readSse, type SseFrame } from "./sse.js";
import {
  isTerminalJobState,
  SCHEMA_VERSION,
  SCHEMA_VERSION_HEADER,
  type ArtifactDownload,
  type ArtifactRef,
  type CapabilityDescriptor,
  type ClientOptions,
  type FetchLike,
  type Health,
  type Job,
  type JobEvent,
  type JobPage,
  type ListJobsOptions,
  type ModelSummary,
  type OperationEstimate,
  type OperationRequest,
  type ProviderSummary,
  type Receipt,
  type RuntimeCapabilities,
  type SubmitJobRequest,
  type SubmitJobResult,
  type SubscribeOptions,
  type UploadBody,
  type UploadOptions,
  type ValidatedOperation,
  type WaitOptions,
} from "./types.js";

const DEFAULT_MAX_RECONNECTS = 5;
const DEFAULT_RECONNECT_DELAY_MS = 100;
/** How long `jobs.wait` waits before it reads the job again when the event stream could not be followed. */
const WAIT_RETRY_MS = 250;

export interface CapabilitiesApi {
  /** Every operation's capability descriptor. */
  list(): Promise<CapabilityDescriptor[]>;
}

export interface ProvidersApi {
  /** The providers the capabilities name, with their operations and models. */
  list(): Promise<ProviderSummary[]>;
}

export interface ModelsApi {
  /** The catalog models the capabilities name. */
  list(): Promise<ModelSummary[]>;
}

export interface OperationsApi {
  /** Run every check a submission would run, without running anything. */
  validate(request: OperationRequest): Promise<ValidatedOperation>;
  /** What the request would cost and what the policy would decide. */
  estimate(request: OperationRequest): Promise<OperationEstimate>;
}

export interface JobsApi {
  submit(request: SubmitJobRequest): Promise<SubmitJobResult>;
  get(id: string): Promise<Job>;
  list(options?: ListJobsOptions): Promise<JobPage>;
  /** Resolve with the job once it is completed, failed or cancelled. */
  wait(id: string, options?: WaitOptions): Promise<Job>;
  /** The job's events, from the first (or after `lastEventId`) through the end of the stream once the job is terminal. */
  subscribe(id: string, options?: SubscribeOptions): AsyncIterable<JobEvent>;
  cancel(id: string): Promise<Job>;
  retry(id: string, options?: { acknowledgeUnknown?: boolean }): Promise<Job>;
  /** Sends the client's `approvalToken`, the only credential the runtime approves with. */
  approve(id: string): Promise<Job>;
}

export interface ArtifactsApi {
  /** Stream bytes into the runtime's content-addressed artifact store. */
  upload(body: UploadBody, options?: UploadOptions): Promise<ArtifactRef>;
  /** Download an artifact by its sha256 (a job artifact's `hash.value`). */
  download(id: string): Promise<ArtifactDownload>;
}

export interface ReceiptsApi {
  /** A receipt by its execution id. */
  get(executionId: string): Promise<Receipt>;
  /** The receipt of a job that ran. */
  forJob(jobId: string): Promise<Receipt>;
}

interface Call {
  /** The bearer token for this call instead of the API token. */
  token?: string;
  query?: URLSearchParams;
  json?: unknown;
  body?: UploadBody;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

type FetchInit = RequestInit & { duplex?: "half" };

function isStream(body: unknown): body is ReadableStream<Uint8Array> {
  return Boolean(body) && typeof (body as { getReader?: unknown }).getReader === "function";
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function invalidResponse(message: string, status: number): VibeFrameApiError {
  return new VibeFrameApiError({ code: "INVALID_RESPONSE", message, status });
}

function eventOf(frame: SseFrame, status: number): JobEvent | undefined {
  if (frame.data === "") return undefined;
  let event: unknown;
  try {
    event = JSON.parse(frame.data);
  } catch {
    throw invalidResponse("The runtime sent an event that is not JSON.", status);
  }
  const candidate = event as Partial<JobEvent> | null;
  if (!candidate || typeof candidate.seq !== "number" || typeof candidate.jobId !== "string") {
    throw invalidResponse("The runtime sent an event without a seq and a job id.", status);
  }
  return candidate as JobEvent;
}

export class VibeFrameClient {
  readonly baseUrl: string;
  readonly capabilities: CapabilitiesApi;
  readonly providers: ProvidersApi;
  readonly models: ModelsApi;
  readonly operations: OperationsApi;
  readonly jobs: JobsApi;
  readonly artifacts: ArtifactsApi;
  readonly receipts: ReceiptsApi;
  readonly #token: string | undefined;
  readonly #approvalToken: string | undefined;
  readonly #fetch: FetchLike;

  constructor(options: ClientOptions) {
    if (typeof options.baseUrl !== "string" || !/^https?:\/\//i.test(options.baseUrl)) {
      throw new TypeError("baseUrl must be an http(s) URL, e.g. the apiUrl that `vibe runtime start --json` prints.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    this.#approvalToken = options.approvalToken;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

    this.capabilities = {
      list: async () => (await this.#json<{ capabilities: CapabilityDescriptor[] }>("GET", "/v1/capabilities")).capabilities,
    };
    this.providers = {
      list: async () => (await this.#json<{ providers: ProviderSummary[] }>("GET", "/v1/providers")).providers,
    };
    this.models = {
      list: async () => (await this.#json<{ models: ModelSummary[] }>("GET", "/v1/models")).models,
    };
    this.operations = {
      validate: async (request) => (await this.#json<{ validated: ValidatedOperation }>("POST", "/v1/operations/validate", { json: request })).validated,
      estimate: async (request) => (await this.#json<{ estimate: OperationEstimate }>("POST", "/v1/operations/estimate", { json: request })).estimate,
    };
    this.jobs = {
      submit: (request) => this.#submit(request),
      get: (id) => this.#getJob(id),
      list: (options) => this.#listJobs(options ?? {}),
      wait: (id, options) => this.#wait(id, options ?? {}),
      subscribe: (id, options) => this.#subscribe(id, options ?? {}),
      cancel: (id) => this.#jobAction(id, "cancel", {}),
      retry: (id, options) => this.#jobAction(id, "retry", options?.acknowledgeUnknown ? { acknowledgeUnknown: true } : {}),
      approve: async (id) =>
        (await this.#json<{ job: Job }>("POST", `/v1/jobs/${segment(id)}/approve`, { json: {}, token: this.#approvalToken ?? this.#token })).job,
    };
    this.artifacts = {
      upload: (body, options) => this.#upload(body, options ?? {}),
      download: (id) => this.#download(id),
    };
    this.receipts = {
      get: async (executionId) => (await this.#json<{ receipt: Receipt }>("GET", `/v1/receipts/${segment(executionId)}`)).receipt,
      forJob: async (jobId) => (await this.#json<{ receipt: Receipt }>("GET", `/v1/jobs/${segment(jobId)}/receipt`)).receipt,
    };
  }

  /** The runtime's version, runtime id, pid, state directory and job counts. */
  async health(): Promise<Health> {
    const { status, version, runtimeId, pid, stateDir, counts } = await this.#json<Health>("GET", "/v1/health");
    return { status, version, runtimeId, pid, stateDir, counts };
  }

  /** What the runtime's machine can run locally: FFmpeg tools, CPU, memory, free disk, local endpoints and the local concurrency limit. */
  async runtimeCapabilities(): Promise<RuntimeCapabilities> {
    return (await this.#json<{ capabilities: RuntimeCapabilities }>("GET", "/v1/runtime/capabilities")).capabilities;
  }

  /** Send one request; a non-2xx answer is thrown as a `VibeFrameApiError`. */
  async #send(method: "GET" | "POST", path: string, call: Call = {}): Promise<Response> {
    const headers: Record<string, string> = { [SCHEMA_VERSION_HEADER]: SCHEMA_VERSION, Accept: "application/json", ...call.headers };
    const token = call.token ?? this.#token;
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    const init: FetchInit = { method, headers };
    if (call.json !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(call.json);
    } else if (call.body !== undefined) {
      init.body = call.body as BodyInit;
      // A streamed request body needs half duplex in the fetch standard.
      if (isStream(call.body)) init.duplex = "half";
    }
    if (call.signal) init.signal = call.signal;
    const query = call.query?.toString();
    const response = await this.#fetch(`${this.baseUrl}${path}${query ? `?${query}` : ""}`, init);
    if (!response.ok) throw await errorFromResponse(response);
    return response;
  }

  async #json<T>(method: "GET" | "POST", path: string, call: Call = {}): Promise<T> {
    const response = await this.#send(method, path, call);
    try {
      return (await response.json()) as T;
    } catch {
      throw invalidResponse(`${method} ${path} answered ${response.status} with a body that is not JSON.`, response.status);
    }
  }

  #submit(request: SubmitJobRequest): Promise<SubmitJobResult> {
    const { idempotencyKey, correlationId, caller, routing, outcome, cwd, operation, params } = request;
    const body = {
      operation,
      params,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(correlationId !== undefined ? { correlationId } : {}),
      ...(caller !== undefined ? { caller } : {}),
      ...(routing !== undefined ? { routing } : {}),
      ...(outcome !== undefined ? { outcome } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
    };
    return this.#json<SubmitJobResult>("POST", "/v1/jobs", { json: body }).then(({ job, replay }) => ({ job, replay }));
  }

  async #getJob(id: string, signal?: AbortSignal): Promise<Job> {
    return (await this.#json<{ job: Job }>("GET", `/v1/jobs/${segment(id)}`, signal ? { signal } : {})).job;
  }

  async #listJobs(options: ListJobsOptions): Promise<JobPage> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.state !== undefined) query.set("state", Array.isArray(options.state) ? options.state.join(",") : options.state);
    if (options.correlationId !== undefined) query.set("correlationId", options.correlationId);
    const { jobs, nextCursor } = await this.#json<JobPage>("GET", "/v1/jobs", { query });
    return { jobs, nextCursor };
  }

  async #jobAction(id: string, action: "cancel" | "retry", body: Record<string, unknown>): Promise<Job> {
    return (await this.#json<{ job: Job }>("POST", `/v1/jobs/${segment(id)}/${action}`, { json: body })).job;
  }

  async *#subscribe(id: string, options: SubscribeOptions): AsyncGenerator<JobEvent> {
    const { signal } = options;
    const maxReconnects = options.maxReconnects ?? DEFAULT_MAX_RECONNECTS;
    const baseDelay = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    let last = options.lastEventId;
    let terminal = false;
    let failures = 0;
    for (;;) {
      let progressed = false;
      let ended = false;
      let cause: unknown;
      const headers: Record<string, string> = { Accept: "text/event-stream", ...(last !== undefined ? { "Last-Event-ID": String(last) } : {}) };
      const response = await this.#send("GET", `/v1/jobs/${segment(id)}/events`, { headers, ...(signal ? { signal } : {}) }).catch((error: unknown) => {
        // A refusal (401, 404, ...) or an abort ends the subscription; a network failure is a drop.
        if (error instanceof VibeFrameApiError || signal?.aborted) throw error;
        cause = error;
        return undefined;
      });
      if (response) {
        if (!response.body) throw invalidResponse("The event stream response has no body.", response.status);
        try {
          for await (const frame of readSse(response.body)) {
            const event = eventOf(frame, response.status);
            if (!event || event.jobId !== id) continue;
            if (last !== undefined && event.seq <= last) continue;
            last = event.seq;
            progressed = true;
            if (isTerminalJobState(event.state)) terminal = true;
            yield event;
          }
          ended = true;
        } catch (error) {
          if (error instanceof VibeFrameApiError || signal?.aborted) throw error;
          cause = error;
        }
      }
      if (ended) {
        if (terminal) return;
        // The runtime ends a stream once the job is terminal; an end without a terminal event here means it was terminal before this replay, or the runtime is stopping.
        const job = await this.#getJob(id, signal);
        if (isTerminalJobState(job.state)) return;
      }
      if (progressed) failures = 0;
      failures += 1;
      if (failures > maxReconnects) {
        throw new VibeFrameApiError({
          code: "STREAM_INTERRUPTED",
          message: `The event stream of job ${id} dropped ${failures} times in a row before the job ended.`,
          status: 0,
          retryable: true,
          data: { jobId: id, ...(last !== undefined ? { lastEventId: last } : {}), ...(cause !== undefined ? { cause: String(cause) } : {}) },
        });
      }
      await sleep(baseDelay * 2 ** (failures - 1), signal);
    }
  }

  async #wait(id: string, options: WaitOptions): Promise<Job> {
    const controller = new AbortController();
    const outer = options.signal;
    if (outer?.aborted) throw abortReason(outer);
    const onAbort = () => controller.abort(outer?.reason);
    outer?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer =
      options.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, options.timeoutMs)
        : undefined;
    const signal = controller.signal;
    try {
      let last: number | undefined;
      for (;;) {
        const job = await this.#getJob(id, signal);
        if (isTerminalJobState(job.state)) return job;
        try {
          for await (const event of this.#subscribe(id, { signal, ...(last !== undefined ? { lastEventId: last } : {}) })) last = event.seq;
        } catch (error) {
          if (signal.aborted) throw error;
          if (!(error instanceof VibeFrameApiError) || error.code !== "STREAM_INTERRUPTED") throw error;
          // The stream cannot be kept open: read the job again after a pause.
          await sleep(WAIT_RETRY_MS, signal);
        }
      }
    } catch (error) {
      if (timedOut) {
        throw new VibeFrameApiError({
          code: "TIMEOUT",
          message: `Job ${id} did not end within ${options.timeoutMs} ms; it keeps running.`,
          status: 0,
          retryable: true,
          data: { jobId: id, timeoutMs: options.timeoutMs },
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    }
  }

  async #upload(body: UploadBody, options: UploadOptions): Promise<ArtifactRef> {
    const headers: Record<string, string> = { "Content-Type": options.mimeType ?? (body instanceof Blob && body.type ? body.type : "application/octet-stream") };
    return (await this.#json<{ artifact: ArtifactRef }>("POST", "/v1/artifacts", { body, headers })).artifact;
  }

  async #download(id: string): Promise<ArtifactDownload> {
    const response = await this.#send("GET", `/v1/artifacts/${segment(id)}`, { headers: { Accept: "*/*" } });
    const length = response.headers.get("content-length");
    const body =
      response.body ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    return {
      body,
      bytes: length !== null && /^\d+$/.test(length) ? Number(length) : undefined,
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
      response,
    };
  }
}

/** A client for the runtime at `baseUrl`. */
export function createClient(options: ClientOptions): VibeFrameClient {
  return new VibeFrameClient(options);
}
