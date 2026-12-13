/**
 * The transition table is the only definition of legal moves: every
 * (from, to) pair is checked against it, with and without each gating reason.
 */

import { describe, expect, it } from "vitest";

import {
  ACTIVE_STATES,
  GATED_REASONS,
  INVALID_TRANSITION,
  InvalidTransitionError,
  JOB_STATES,
  TERMINAL_STATES,
  TRANSITIONS,
  canTransition,
  edgeReasons,
  isRetryTransition,
  type GatedReason,
  type JobState,
} from "./states.js";

const REASONS: Array<string | undefined> = [undefined, "anything", ...GATED_REASONS];

describe("job state transition table", () => {
  it("accepts exactly the table's pairs, honouring the gating reason", () => {
    for (const from of JOB_STATES) {
      for (const to of JOB_STATES) {
        const edge = TRANSITIONS[from].find((e) => e.to === to);
        for (const reason of REASONS) {
          const expected =
            edge !== undefined && (edge.reason === undefined || [edge.reason].flat().includes(reason as GatedReason));
          expect(
            canTransition(from, to, reason),
            `${from} -> ${to} (${reason ?? "no reason"})`
          ).toBe(expected);
        }
      }
    }
  });

  it("lists every state once and only legal targets", () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...JOB_STATES].sort());
    for (const from of JOB_STATES) {
      const targets = TRANSITIONS[from].map((e) => e.to);
      expect(new Set(targets).size).toBe(targets.length);
      for (const to of targets) expect(JOB_STATES).toContain(to);
    }
  });

  it("lets nothing out of completed", () => {
    for (const to of JOB_STATES) {
      for (const reason of REASONS) expect(canTransition("completed", to, reason)).toBe(false);
    }
  });

  it("leaves failed and cancelled only through an explicit retry", () => {
    for (const from of ["failed", "cancelled"] as const) {
      for (const to of JOB_STATES) {
        for (const reason of REASONS) {
          if (canTransition(from, to, reason)) expect(reason).toBe("retry");
        }
      }
    }
    expect(canTransition("failed", "queued", "retry")).toBe(true);
    expect(canTransition("cancelled", "queued", "retry")).toBe(true);
    expect(canTransition("failed", "waiting_external", "retry")).toBe(true);
    expect(canTransition("cancelled", "waiting_external", "retry")).toBe(false);
  });

  it("never settles an unknown external state without reconcile or an acknowledged retry", () => {
    for (const reason of REASONS) {
      expect(canTransition("unknown_external_state", "completed", reason)).toBe(false);
      expect(canTransition("unknown_external_state", "cancelled", reason)).toBe(false);
      expect(canTransition("unknown_external_state", "failed", reason)).toBe(
        reason === "reconcile"
      );
      expect(canTransition("unknown_external_state", "waiting_external", reason)).toBe(
        reason === "reconcile"
      );
      expect(canTransition("unknown_external_state", "queued", reason)).toBe(
        reason === "acknowledged_retry"
      );
      expect(canTransition("unknown_external_state", "waiting_approval", reason)).toBe(
        reason === "acknowledged_retry"
      );
    }
  });

  it("leaves waiting_approval for queued only when approved, or ends it", () => {
    for (const to of JOB_STATES) {
      for (const reason of REASONS) {
        const expected =
          (to === "queued" && reason === "approved") || to === "cancelled" || to === "failed";
        expect(canTransition("waiting_approval", to, reason), `${to} (${reason ?? "none"})`).toBe(
          expected
        );
      }
    }
  });

  it("lets a retry wait for approval only with the retry's own gating reason", () => {
    for (const reason of REASONS) {
      expect(canTransition("failed", "waiting_approval", reason)).toBe(reason === "retry");
      expect(canTransition("cancelled", "waiting_approval", reason)).toBe(reason === "retry");
    }
    for (const from of JOB_STATES) {
      if (["failed", "cancelled", "unknown_external_state"].includes(from)) continue;
      // A routing fallback waits for approval with its own gating reason (below).
      const fallbackFrom = from === "running" || from === "submitting";
      // So does the next attempt under an outcome contract, from any state an attempt ends in.
      const improveFrom = fallbackFrom || from === "waiting_external" || from === "collecting";
      for (const reason of REASONS) {
        expect(canTransition(from, "waiting_approval", reason), `${from} (${reason ?? "none"})`).toBe(
          (fallbackFrom && reason === "fallback") || (improveFrom && reason === "improve")
        );
      }
    }
  });

  it("moves a running or submitting job back to queued or waiting_approval only as a routing fallback, a new attempt", () => {
    for (const from of ["running", "submitting"] as const) {
      for (const to of ["queued", "waiting_approval"] as const) {
        for (const reason of REASONS) {
          expect(canTransition(from, to, reason), `${from} -> ${to} (${reason ?? "none"})`).toBe(reason === "fallback" || reason === "improve");
        }
      }
    }
    for (const from of JOB_STATES) {
      if (from === "running" || from === "submitting") continue;
      for (const to of JOB_STATES) {
        expect(canTransition(from, to, "fallback") && TRANSITIONS[from].find((e) => e.to === to)?.reason === "fallback").toBe(false);
      }
    }
    expect(isRetryTransition("fallback")).toBe(true);
    expect(isRetryTransition("retry")).toBe(true);
    expect(isRetryTransition("approved")).toBe(false);
  });

  it("separates terminal and slot-holding states", () => {
    for (const state of TERMINAL_STATES) expect(ACTIVE_STATES).not.toContain(state);
    expect(ACTIVE_STATES).not.toContain("queued" satisfies JobState);
    expect(ACTIVE_STATES).not.toContain("waiting_approval" satisfies JobState);
    expect(TERMINAL_STATES).not.toContain("waiting_approval" satisfies JobState);
    expect(ACTIVE_STATES).not.toContain("unknown_external_state" satisfies JobState);
  });

  it("moves a job whose attempt ended back to queued or waiting_approval under an outcome contract only with improve, a new attempt", () => {
    const attemptEnds = ["running", "submitting", "waiting_external", "collecting"] as const;
    for (const from of attemptEnds) {
      for (const to of ["queued", "waiting_approval"] as const) {
        expect(canTransition(from, to, "improve"), `${from} -> ${to}`).toBe(true);
        expect(canTransition(from, to), `${from} -> ${to} (none)`).toBe(false);
        expect(canTransition(from, to, "retry"), `${from} -> ${to} (retry)`).toBe(false);
      }
    }
    for (const from of JOB_STATES) {
      for (const to of JOB_STATES) {
        const edge = TRANSITIONS[from].find((e) => e.to === to);
        const improves = edge !== undefined && (edgeReasons(edge) ?? []).includes("improve");
        expect(improves, `${from} -> ${to}`).toBe((attemptEnds as readonly string[]).includes(from) && (to === "queued" || to === "waiting_approval"));
      }
    }
    for (const reason of REASONS) {
      expect(canTransition("waiting_external", "queued", reason)).toBe(reason === "improve");
      expect(canTransition("collecting", "queued", reason)).toBe(reason === "improve");
    }
    expect(GATED_REASONS).toContain("improve");
    expect(isRetryTransition("improve")).toBe(true);
    expect(new InvalidTransitionError("job_x", "running", "queued").message).toContain('"fallback" or "improve"');
  });

  it("names the refused move in a stable error", () => {
    const error = new InvalidTransitionError("job_x", "unknown_external_state", "queued", "retry");
    expect(error.code).toBe(INVALID_TRANSITION);
    expect(error.message).toContain("acknowledged_retry");
    expect(error).toBeInstanceOf(Error);
  });
});
