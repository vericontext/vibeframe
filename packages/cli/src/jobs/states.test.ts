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
            edge !== undefined && (edge.reason === undefined || edge.reason === reason);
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
    }
  });

  it("separates terminal and slot-holding states", () => {
    for (const state of TERMINAL_STATES) expect(ACTIVE_STATES).not.toContain(state);
    expect(ACTIVE_STATES).not.toContain("queued" satisfies JobState);
    expect(ACTIVE_STATES).not.toContain("unknown_external_state" satisfies JobState);
  });

  it("names the refused move in a stable error", () => {
    const error = new InvalidTransitionError("job_x", "unknown_external_state", "queued", "retry");
    expect(error.code).toBe(INVALID_TRANSITION);
    expect(error.message).toContain("acknowledged_retry");
    expect(error).toBeInstanceOf(Error);
  });
});
