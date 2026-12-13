/**
 * Pages of `GET /v1/jobs`.
 *
 * Jobs are ordered by `(createdAt, id)`, a key no two jobs share, so a
 * page boundary is exact: the cursor is the key of a page's last job,
 * base64url-encoded and opaque to the caller, and the next page holds the
 * jobs after it. A job created while a caller walks the pages appears on
 * a later page or not at all, never twice. `nextCursor` is null on the
 * last page. Filters (state, correlation id) apply before paging, so a
 * cursor walks the filtered list.
 */

import { usageError, type StructuredError } from "../commands/output.js";
import { JOB_STATES, isJobState, type JobState } from "../jobs/states.js";
import type { Job } from "../jobs/store.js";

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

interface CursorKey {
  createdAt: string;
  id: string;
}

export interface JobsQuery {
  limit: number;
  after: CursorKey | null;
  /** The states to list; null for every state. */
  states: JobState[] | null;
  /** Only jobs with this correlation id (exact equality); null for any. */
  correlationId: string | null;
}

export interface JobsPage {
  jobs: Job[];
  nextCursor: string | null;
}

function compareKey(a: CursorKey, b: CursorKey): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function encodeCursor(job: Pick<Job, "createdAt" | "id">): string {
  return Buffer.from(JSON.stringify([job.createdAt, job.id]), "utf-8").toString("base64url");
}

function decodeCursor(raw: string): CursorKey | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return undefined;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8")) as unknown;
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
      return { createdAt: value[0], id: value[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Read `limit`, `cursor`, `state` (one state, or several separated by commas) and `correlationId` from a query string. */
export function parseJobsQuery(query: URLSearchParams): { ok: true; query: JobsQuery } | { ok: false; failure: StructuredError } {
  let limit = DEFAULT_PAGE_LIMIT;
  const rawLimit = query.get("limit");
  if (rawLimit !== null) {
    limit = /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
      return { ok: false, failure: usageError(`limit must be an integer from 1 to ${MAX_PAGE_LIMIT}, got "${rawLimit}".`) };
    }
  }
  let after: CursorKey | null = null;
  const rawCursor = query.get("cursor");
  if (rawCursor !== null && rawCursor !== "") {
    const decoded = decodeCursor(rawCursor);
    if (!decoded) return { ok: false, failure: usageError("cursor is not a cursor this API returned.", "Pass the nextCursor of the previous page as it was, or leave it out for the first page.") };
    after = decoded;
  }
  let states: JobState[] | null = null;
  const rawState = query.get("state");
  if (rawState !== null && rawState !== "") {
    const names = rawState.split(",").map((s) => s.trim());
    const unknown = names.filter((name) => !isJobState(name));
    if (unknown.length > 0) return { ok: false, failure: usageError(`Unknown job state "${unknown[0]}"; states are ${JOB_STATES.join(", ")}.`) };
    states = names as JobState[];
  }
  const rawCorrelation = query.get("correlationId");
  const correlationId = rawCorrelation !== null && rawCorrelation !== "" ? rawCorrelation : null;
  return { ok: true, query: { limit, after, states, correlationId } };
}

/** One page of `jobs` (in any order) for `query`. */
export function pageOfJobs(jobs: Job[], query: JobsQuery): JobsPage {
  const sorted = [...jobs].sort(compareKey);
  const after = query.after;
  const rest = after ? sorted.filter((job) => compareKey(job, after) > 0) : sorted;
  const page = rest.slice(0, query.limit);
  const more = rest.length > page.length;
  return { jobs: page, nextCursor: more ? encodeCursor(page[page.length - 1]) : null };
}
