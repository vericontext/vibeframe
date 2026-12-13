/**
 * `jobs.subscribe` across a dropped event stream, against the CLI's runtime
 * fixture (a real runtime process on the fake provider network) whose
 * video job is held at the provider until a gate file exists.
 *
 * A `fetch` passed to the client cuts the first event-stream response after
 * its first two events, while the job is still held: once as a connection
 * error, once as a clean end of the body. The subscription reconnects with
 * the last seq it yielded, the gate is released, and it reads on through
 * the terminal event. What it yielded equals the job's event list from the
 * runtime's store, each event once with strictly increasing seqs, and the
 * job completed (the drop cancelled nothing).
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createClient, isTerminalJobState, type FetchLike, type JobEvent } from "./index.js";
import { sandbox, startFixture, stopAll } from "./testing/runtime.js";

afterEach(stopAll);

const FRAMES_BEFORE_CUT = 2;
const VIDEO = { provider: "runway", prompt: "a paper boat drifts", duration: 5, output: "clip.mp4" };

type Cut = "error" | "close";

interface CuttingFetch {
  fetch: FetchLike;
  /** The Last-Event-ID each event-stream request sent (undefined for none). */
  streamRequests: Array<string | undefined>;
  cuts: number;
}

/**
 * A `fetch` that passes the first event-stream response through up to the
 * end of its first `FRAMES_BEFORE_CUT` frames, then drops it: the body
 * errors (`error`) or ends (`close`) on the next read. `onReconnect` runs
 * when the second event-stream request goes out. Everything else passes
 * through untouched.
 */
function cuttingFetch(cut: Cut, onReconnect: () => void): CuttingFetch {
  const state: CuttingFetch = { fetch: async () => new Response(null), streamRequests: [], cuts: 0 };
  state.fetch = async (input, init) => {
    const isStream = /\/events$/.test(new URL(String(input)).pathname);
    if (isStream) {
      state.streamRequests.push(new Headers(init?.headers).get("last-event-id") ?? undefined);
      if (state.streamRequests.length === 2) onReconnect();
    }
    const response = await fetch(input, init);
    if (!isStream) return response;
    if (state.streamRequests.length > 1 || !response.body) return response;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let pending = new Uint8Array(0);
    let dropped = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (dropped) {
          state.cuts += 1;
          await reader.cancel();
          if (cut === "error") controller.error(new TypeError("terminated: the test dropped the connection"));
          else controller.close();
          return;
        }
        const chunk = await reader.read();
        if (chunk.done) {
          controller.close();
          return;
        }
        // Forward whole frames only, up to the end of the cut-off frame.
        const joined = new Uint8Array(pending.length + chunk.value.length);
        joined.set(pending);
        joined.set(chunk.value, pending.length);
        text += decoder.decode(chunk.value, { stream: true });
        let frames = 0;
        let end = -1;
        for (let at = text.indexOf("\n\n"); at >= 0 && frames < FRAMES_BEFORE_CUT; at = text.indexOf("\n\n", at + 2)) {
          frames += 1;
          end = at + 2;
        }
        if (frames < FRAMES_BEFORE_CUT) {
          pending = joined;
          return;
        }
        // Count the cut in bytes: the events' JSON may hold non-ASCII text.
        const cutBytes = new TextEncoder().encode(text.slice(0, end)).length;
        controller.enqueue(joined.subarray(0, cutBytes));
        dropped = true;
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  return state;
}

/** The job's events as the store holds them (`Accept: application/json` returns the list once). */
async function storedEvents(apiUrl: string, token: string, jobId: string): Promise<JobEvent[]> {
  const response = await fetch(`${apiUrl}/v1/jobs/${jobId}/events`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  expect(response.status).toBe(200);
  return ((await response.json()) as { events: JobEvent[] }).events;
}

describe("jobs.subscribe resumes a dropped event stream", () => {
  it.each<Cut>(["error", "close"])("after the stream is cut (%s) mid-job, yields every event exactly once through the terminal event", async (cut) => {
    const box = sandbox();
    const gate = join(box.root, "gate");
    const runtime = await startFixture(box, gate);
    // The provider holds the job until the stream was cut and the client reconnects.
    let beforeReconnect: JobEvent[] | undefined;
    const seen: JobEvent[] = [];
    const cutter = cuttingFetch(cut, () => {
      beforeReconnect = [...seen];
      writeFileSync(gate, "");
    });
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken, fetch: cutter.fetch });

    const { job } = await client.jobs.submit({ operation: "video.generate", params: VIDEO });
    for await (const event of client.jobs.subscribe(job.id, { reconnectDelayMs: 20 })) seen.push(event);

    expect(cutter.cuts).toBe(1);
    expect(cutter.streamRequests.length).toBeGreaterThanOrEqual(2);
    expect(cutter.streamRequests[0]).toBeUndefined();
    expect(cutter.streamRequests[1]).toBe(String(seen[FRAMES_BEFORE_CUT - 1].seq));
    // The first connection gave exactly the events before the cut, none of them terminal.
    expect(beforeReconnect).toEqual(seen.slice(0, FRAMES_BEFORE_CUT));
    expect(beforeReconnect?.some((event) => isTerminalJobState(event.state))).toBe(false);

    const seqs = seen.map((event) => event.seq);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seen.at(-1)?.state).toBe("completed");
    expect(seen.some((event) => event.state === "cancelled" || event.state === "cancel_requested")).toBe(false);

    const stored = await storedEvents(runtime.apiUrl, runtime.apiToken, job.id);
    expect(seen).toEqual(stored);
    expect((await client.jobs.get(job.id)).state).toBe("completed");
  });

  it("starts after lastEventId, and on a terminal job reads what is left and ends", async () => {
    const box = sandbox();
    const gate = join(box.root, "gate");
    writeFileSync(gate, "");
    const runtime = await startFixture(box, gate);
    const client = createClient({ baseUrl: runtime.apiUrl, token: runtime.apiToken });

    const { job } = await client.jobs.submit({ operation: "video.generate", params: VIDEO });
    expect((await client.jobs.wait(job.id, { timeoutMs: 30_000 })).state).toBe("completed");
    const all: JobEvent[] = [];
    for await (const event of client.jobs.subscribe(job.id)) all.push(event);
    expect(all).toEqual(await storedEvents(runtime.apiUrl, runtime.apiToken, job.id));

    const after = all[1].seq;
    const rest: JobEvent[] = [];
    for await (const event of client.jobs.subscribe(job.id, { lastEventId: after })) rest.push(event);
    expect(rest).toEqual(all.slice(2));

    const none: JobEvent[] = [];
    for await (const event of client.jobs.subscribe(job.id, { lastEventId: all.at(-1)?.seq ?? 0 })) none.push(event);
    expect(none).toEqual([]);
  });
});
