/**
 * Job events over Server-Sent Events, with a reconnect in the middle of a
 * job. The job is held open by the simulated asynchronous video provider
 * (it keeps answering "running" until released), the stream is dropped
 * while the job waits at the provider, events are committed while no
 * client listens, and a reconnect with the last seq seen reads to the end.
 * Both connections together equal the store's event list: the same seqs,
 * strictly increasing, nothing missing and nothing twice. The disconnect
 * cancels nothing, and the store's listener is gone after each disconnect.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { JobEvent, JobStore } from "../jobs/store.js";
import { openStream, startApiRuntime, type ApiRuntime, type SseFrame } from "../testing/api-runtime.js";
import { createFakeProviderNetwork, simulateAsyncVideoProvider, type FakeProviderNetwork, type SimulatedAsyncVideo } from "../testing/fake-provider-network.js";

let api: ApiRuntime | undefined;
let net: FakeProviderNetwork;
let sim: SimulatedAsyncVideo;
const savedEnv = { ...process.env };

/** Count the store's live subscriptions, and let a test wait until there are none. */
function countListeners(store: JobStore): { active(): number; none(): Promise<void> } {
  let active = 0;
  let waiters: Array<() => void> = [];
  const subscribe = store.subscribe.bind(store);
  store.subscribe = (listener) => {
    active += 1;
    const off = subscribe(listener);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      off();
      active -= 1;
      if (active === 0) {
        for (const wake of waiters) wake();
        waiters = [];
      }
    };
  };
  return {
    active: () => active,
    none: () => (active === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve))),
  };
}

beforeEach(() => {
  Object.assign(process.env, { XAI_API_KEY: "test-xai", VIBE_TAKES: "off" });
  net = createFakeProviderNetwork();
  net.install();
  sim = simulateAsyncVideoProvider(net, { held: true, pollsUntilDone: 0 });
});

afterEach(async () => {
  sim.release();
  await api?.stop();
  api = undefined;
  net.uninstall();
  process.env = { ...savedEnv };
});

const GROK = { provider: "grok", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" };

function eventsOf(frames: SseFrame[]): JobEvent[] {
  return frames.map((frame) => {
    const event = JSON.parse(frame.data ?? "null") as JobEvent;
    expect(frame.id).toBe(String(event.seq));
    expect(frame.event).toBe(event.type);
    return event;
  });
}

async function submitVideo(runtime: ApiRuntime): Promise<string> {
  const response = await runtime.request("POST", "/v1/jobs", { body: { operation: "video.generate", params: GROK } });
  if (response.status !== 201) throw new Error(`submit ${response.status}: ${response.text}`);
  return (response.json as { job: { id: string } }).job.id;
}

describe("SSE reconnection", () => {
  it("drops the stream mid-job, reconnects with Last-Event-ID, and the two connections equal the store's events with the job completed and nothing cancelled", async () => {
    api = await startApiRuntime();
    const { runtime } = api;
    const listeners = countListeners(runtime.store);
    const jobId = await submitVideo(api);

    const first = await openStream(api.url, `/v1/jobs/${jobId}/events`, { token: api.token });
    expect(first.response.statusCode).toBe(200);
    expect(first.response.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(first.response.headers["vibeframe-schema-version"]).toBe("1");
    // The submit goes out; the provider holds the job.
    await runtime.engine.idle();
    expect(runtime.store.getJob(jobId)?.state).toBe("waiting_external");
    const before = runtime.store.events(jobId).length;
    const seen = eventsOf(await first.waitFor(before));
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(listeners.active()).toBe(1);

    first.destroy();
    await listeners.none();
    expect(runtime.store.getJob(jobId)?.state).toBe("waiting_external");

    // While nobody listens: a poll that still finds it running, then the provider finishes it.
    await runtime.engine.tick();
    await runtime.engine.idle();
    sim.release();
    await runtime.engine.tick();
    await runtime.engine.idle();
    expect(runtime.store.getJob(jobId)?.state).toBe("completed");

    const last = seen[seen.length - 1].seq;
    const second = await openStream(api.url, `/v1/jobs/${jobId}/events`, { token: api.token, headers: { "Last-Event-ID": String(last) } });
    const rest = eventsOf(await second.ended());
    expect(rest.length).toBeGreaterThan(0);

    const all = [...seen, ...rest];
    const stored = runtime.store.events(jobId);
    expect(all.map((e) => e.seq)).toEqual(stored.map((e) => e.seq));
    expect(all).toEqual(stored);
    for (let i = 1; i < all.length; i++) expect(all[i].seq).toBeGreaterThan(all[i - 1].seq);
    expect(runtime.store.getJob(jobId)?.state).toBe("completed");
    expect(stored.some((e) => e.type.includes("cancel") || e.state === "cancel_requested" || e.state === "cancelled")).toBe(false);
    expect(sim.counts.grok.cancels).toBe(0);
    await listeners.none();
    expect(listeners.active()).toBe(0);
  });

  it("resumes with the lastEventId query parameter, and a stream opened on a finished job sends what is left and ends", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    api = await startApiRuntime({ hooks: { beforeRun: () => gate } });
    const { runtime } = api;
    const listeners = countListeners(runtime.store);
    const response = await api.request("POST", "/v1/jobs", {
      body: { operation: "image.generate", params: { provider: "mock", prompt: "held", width: 16, height: 16, output: "held.png" } },
    });
    const jobId = (response.json as { job: { id: string } }).job.id;

    const first = await openStream(api.url, `/v1/jobs/${jobId}/events`, { token: api.token });
    const seen = eventsOf(await first.waitFor(1));
    first.destroy();
    await listeners.none();

    release();
    await runtime.engine.idle();
    expect(runtime.store.getJob(jobId)?.state).toBe("completed");

    const second = await openStream(api.url, `/v1/jobs/${jobId}/events?lastEventId=${seen[seen.length - 1].seq}`, { token: api.token });
    const rest = eventsOf(await second.ended());
    expect([...seen, ...rest]).toEqual(runtime.store.events(jobId));

    const whole = await openStream(api.url, `/v1/jobs/${jobId}/events`, { token: api.token });
    expect(eventsOf(await whole.ended())).toEqual(runtime.store.events(jobId));
    await listeners.none();
    expect(listeners.active()).toBe(0);

    const malformed = await api.request("GET", `/v1/jobs/${jobId}/events?lastEventId=-1`);
    expect(malformed.status).toBe(400);
  });

  it("ends an open stream when the runtime stops, without cancelling the job", async () => {
    api = await startApiRuntime();
    const jobId = await submitVideo(api);
    const stream = await openStream(api.url, `/v1/jobs/${jobId}/events`, { token: api.token });
    await api.runtime.engine.idle();
    await stream.waitFor(1);
    const store = api.runtime.store;
    const stopping = api.stop();
    const frames = await stream.ended();
    await stopping;
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.event?.includes("cancel"))).toBe(false);
    expect(sim.counts.grok.cancels).toBe(0);
    expect(store.getJob(jobId)?.state).toBe("waiting_external");
  });
});
