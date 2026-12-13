/**
 * `GET /v1/jobs/{id}/events` as Server-Sent Events.
 *
 * Every frame is one committed job event: `id: <seq>`, `event: <type>`,
 * `data: <the JobEvent as JSON>`, with the job's caller context (when it
 * has one) attached as `caller` on every frame, replayed or live. A client that lost the stream reconnects
 * with the last seq it saw (`Last-Event-ID`, or `?lastEventId=`) and gets
 * exactly the events after it: the stream subscribes to the store first and
 * replays the stored events after that seq in the same synchronous block,
 * so nothing committed in between is missed, and it writes an event only
 * when its seq is above the last one written, so nothing is sent twice.
 *
 * The stream ends once the job is terminal: after an event whose state is
 * terminal, or right away when the job already was after the replay, each
 * time after one more read of the store on the next turn of the event
 * loop, so events committed in the same tick still go out. A comment line
 * is sent on an interval to keep idle connections open. A client that
 * disconnects only stops its stream: the job goes on, and nothing calls
 * the engine.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import { isTerminalState } from "../jobs/states.js";
import type { CallerContext } from "../execution/contract.js";
import type { JobEvent, JobStore } from "../jobs/store.js";

export const HEARTBEAT_INTERVAL_MS = 15_000;

/** An open event stream the server can end when it shuts down. */
export interface EventStream {
  end(): void;
}

/** One SSE frame for a job event, with the job's caller context attached when given. */
export function eventFrame(event: JobEvent, caller?: CallerContext): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(caller ? { ...event, caller } : event)}\n\n`;
}

/** The seq a client resumes after, from `Last-Event-ID` or `lastEventId`; undefined for none, null for a malformed value. */
export function resumeSeqOf(req: IncomingMessage, query: URLSearchParams): number | undefined | null {
  const header = req.headers["last-event-id"];
  const raw = (Array.isArray(header) ? header[0] : header) ?? query.get("lastEventId") ?? undefined;
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d{1,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

export interface StreamOptions {
  store: JobStore;
  jobId: string;
  /** Replay only events with a seq above this one. */
  after?: number;
  /** The job's caller context, attached to every frame. */
  caller?: CallerContext;
  /** Headers every response carries (the schema version). */
  headers: Record<string, string>;
  heartbeatMs?: number;
  /** Replaces known secrets in each frame and header value (the runtime's redactor). */
  redact?: (text: string) => string;
}

/** Start streaming a job's events on `res`. The job must exist. */
export function streamJobEvents(res: ServerResponse, options: StreamOptions): EventStream {
  const { store, jobId } = options;
  let last = options.after ?? 0;
  let ended = false;
  let finishing = false;
  const redact = options.redact ?? ((text: string) => text);

  const headers: Record<string, string> = {
    ...options.headers,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };
  res.writeHead(200, Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, redact(value)])));
  res.flushHeaders();

  const write = (event: JobEvent) => {
    if (ended || event.jobId !== jobId || event.seq <= last) return;
    last = event.seq;
    res.write(redact(eventFrame(event, options.caller)));
  };

  const heartbeat = setInterval(() => {
    if (!ended) res.write(": keep-alive\n\n");
  }, options.heartbeatMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  let unsubscribe: () => void = () => undefined;
  const cleanup = () => {
    unsubscribe();
    clearInterval(heartbeat);
  };
  const end = () => {
    if (ended) return;
    ended = true;
    cleanup();
    if (!res.writableEnded && !res.destroyed) res.end();
  };
  /** The job is terminal: send what the store holds after the last event written, on the next turn, then end. */
  const finish = () => {
    if (finishing || ended) return;
    finishing = true;
    setImmediate(() => {
      if (ended) return;
      try {
        for (const event of store.events(jobId, { after: last })) write(event);
      } catch {
        // The store closed while the runtime stopped: what was written stands.
      }
      end();
    });
  };

  res.on("close", () => {
    ended = true;
    cleanup();
  });

  // Subscribe, then replay, in one synchronous block: no commit can fall between them.
  unsubscribe = store.subscribe((event) => {
    if (event.jobId !== jobId) return;
    write(event);
    if (event.state !== undefined && isTerminalState(event.state)) finish();
  });
  for (const event of store.events(jobId, { after: last })) write(event);
  const job = store.getJob(jobId);
  if (job && isTerminalState(job.state)) finish();

  return { end };
}
