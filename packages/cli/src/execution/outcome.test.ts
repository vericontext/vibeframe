/**
 * The outcome contract parser: what `parseOutcome` accepts (as asked, no
 * defaults filled in), what it refuses (unknown members, wrong types, a
 * range whose min is above its max, a requirement the operation's output
 * cannot have, an unknown evaluator), the spend-limit refusal of a first
 * attempt, and that every entry point refuses a malformed contract with
 * the same usage error before anything runs.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { estimateOperation, executeOperation, prepareOperation, validateOperation } from "./execute.js";
import { MAX_OUTCOME_ATTEMPTS, attemptLimit, outcomeSpendRefusal, parseOutcome, type OutcomeContract } from "./outcome.js";

function accepted(value: unknown, operation: Parameters<typeof parseOutcome>[1] = "video.generate"): OutcomeContract {
  const parsed = parseOutcome(value, operation);
  if ("failure" in parsed) throw new Error(`expected the contract to parse: ${parsed.failure.error}`);
  return parsed.outcome;
}

function refusal(value: unknown, operation: Parameters<typeof parseOutcome>[1] = "video.generate"): string {
  const parsed = parseOutcome(value, operation);
  if (!("failure" in parsed)) throw new Error("expected a refusal");
  expect(parsed.failure.code).toBe("USAGE_ERROR");
  expect(parsed.failure.exitCode).toBe(2);
  return parsed.failure.error;
}

describe("parseOutcome", () => {
  it("accepts every member and returns the contract as asked", () => {
    const contract = {
      requirements: {
        format: "video/mp4",
        resolution: { width: 1280, height: 720 },
        aspectRatio: "16:9",
        durationSeconds: { min: 4, max: 6 },
        audio: "absent",
        artifactCount: 1,
      },
      attempts: { max: 3 },
      maxSpendUsd: "1.50",
      semantic: { evaluator: "mock" },
    };
    expect(accepted(contract)).toEqual(contract);
    expect(accepted({})).toEqual({});
    expect(accepted({ requirements: { durationSeconds: { min: 0 } } })).toEqual({ requirements: { durationSeconds: { min: 0 } } });
    expect(accepted({ requirements: { durationSeconds: { max: 2.5 } } })).toEqual({ requirements: { durationSeconds: { max: 2.5 } } });
    expect(accepted({ requirements: { durationSeconds: { min: 4, max: 4 } } })).toEqual({ requirements: { durationSeconds: { min: 4, max: 4 } } });
  });

  it("defaults the attempt limit to 1 and caps it at the workflow step cap", () => {
    expect(attemptLimit({})).toBe(1);
    expect(attemptLimit(accepted({ attempts: { max: MAX_OUTCOME_ATTEMPTS } }))).toBe(MAX_OUTCOME_ATTEMPTS);
    expect(refusal({ attempts: { max: MAX_OUTCOME_ATTEMPTS + 1 } })).toContain(`1 to ${MAX_OUTCOME_ATTEMPTS}`);
    expect(refusal({ attempts: { max: 0 } })).toContain("outcome.attempts");
    expect(refusal({ attempts: { max: 1.5 } })).toContain("outcome.attempts");
    expect(refusal({ attempts: 2 })).toContain("outcome.attempts");
    expect(refusal({ attempts: { max: 2, backoff: 1 } })).toContain("outcome.attempts");
  });

  it("refuses a value that is not an object, and unknown members at each level", () => {
    expect(refusal("strict")).toBe("outcome must be a JSON object.");
    expect(refusal([])).toBe("outcome must be a JSON object.");
    expect(refusal(null)).toBe("outcome must be a JSON object.");
    expect(refusal({ quality: "best" })).toBe('outcome has an unknown member "quality".');
    expect(refusal({ requirements: { fps: 24 } })).toBe('outcome.requirements has an unknown member "fps".');
    expect(refusal({ requirements: "mp4" })).toBe("outcome.requirements must be a JSON object.");
    expect(refusal({ semantic: { evaluator: "mock", threshold: 0.5 } })).toContain("outcome.semantic");
  });

  it("refuses wrong types and malformed values", () => {
    expect(refusal({ requirements: { format: 4 } })).toContain("outcome.requirements.format");
    expect(refusal({ requirements: { resolution: { width: 0, height: 720 } } })).toContain("resolution");
    expect(refusal({ requirements: { resolution: { width: 1280 } } })).toContain("resolution");
    expect(refusal({ requirements: { resolution: "1280x720" } })).toContain("resolution");
    expect(refusal({ requirements: { aspectRatio: "16/9" } })).toContain("aspectRatio");
    expect(refusal({ requirements: { aspectRatio: "0:9" } })).toContain("aspectRatio");
    expect(refusal({ requirements: { durationSeconds: {} } })).toContain("durationSeconds");
    expect(refusal({ requirements: { durationSeconds: { min: -1 } } })).toContain("non-negative");
    expect(refusal({ requirements: { durationSeconds: { min: "4" } } })).toContain("non-negative");
    expect(refusal({ requirements: { durationSeconds: { min: 4, max: 6, exact: 5 } } })).toContain("durationSeconds");
    expect(refusal({ requirements: { audio: "yes" } })).toContain('"required" or "absent"');
    expect(refusal({ requirements: { artifactCount: 0 } })).toContain("artifactCount");
    expect(refusal({ requirements: { artifactCount: 101 } })).toContain("artifactCount");
    expect(refusal({ maxSpendUsd: 0.5 })).toContain("outcome.maxSpendUsd");
    expect(refusal({ maxSpendUsd: "5e-1" })).toContain("outcome.maxSpendUsd");
    expect(refusal({ maxSpendUsd: "-1" })).toContain("outcome.maxSpendUsd");
  });

  it("refuses a duration range whose min is above its max", () => {
    expect(refusal({ requirements: { durationSeconds: { min: 6, max: 4 } } })).toBe("outcome.requirements.durationSeconds min (6) is above its max (4).");
  });

  it("refuses a requirement the operation's output cannot have", () => {
    expect(refusal({ requirements: { durationSeconds: { min: 1 } } }, "image.generate")).toContain("cannot apply to image.generate");
    expect(refusal({ requirements: { audio: "required" } }, "image.generate")).toContain("no audio track");
    expect(refusal({ requirements: { audio: "absent" } }, "media.thumbnail")).toContain("cannot apply to media.thumbnail");
    expect(refusal({ requirements: { format: "video/mp4" } }, "image.generate")).toContain("image/png");
    expect(refusal({ requirements: { format: "image/png" } }, "video.generate")).toContain("video/mp4");
    expect(refusal({ requirements: { artifactCount: 1 } }, "media.inspect")).toContain("writes no output file");
    // A format that narrows media.resize to a still image rules out a duration.
    expect(refusal({ requirements: { format: "image/png", durationSeconds: { max: 2 } } }, "media.resize")).toContain("writing image/png");
    expect(accepted({ requirements: { format: "video/mp4", durationSeconds: { max: 2 } } }, "media.resize")).toBeDefined();
    expect(accepted({ requirements: { resolution: { width: 8, height: 8 }, aspectRatio: "1:1", format: "image/png" } }, "image.generate")).toBeDefined();
    // A contract with no requirements applies to any operation.
    expect(accepted({ attempts: { max: 1 } }, "media.inspect")).toEqual({ attempts: { max: 1 } });
  });

  it("refuses an unknown semantic evaluator", () => {
    expect(refusal({ semantic: { evaluator: "gemini-judge" } })).toBe('outcome.semantic.evaluator "gemini-judge" is not a known evaluator.');
    expect(refusal({ semantic: {} })).toContain("outcome.semantic");
  });
});

describe("outcomeSpendRefusal", () => {
  const priced = { status: "estimated" as const, usd: "0.40", basis: "catalog", source: "x" };
  it("lets a first attempt within the limit through, and refuses one above it or with no price", () => {
    expect(outcomeSpendRefusal("video.generate", {}, priced)).toBeUndefined();
    expect(outcomeSpendRefusal("video.generate", { maxSpendUsd: "0.40" }, priced)).toBeUndefined();
    const over = outcomeSpendRefusal("video.generate", { maxSpendUsd: "0.39" }, priced);
    expect(over).toMatchObject({ code: "POLICY_DENIED", data: { rule: "outcome_max_spend", maxSpendUsd: "0.39", estimateUsd: "0.40" } });
    const unknown = outcomeSpendRefusal("video.generate", { maxSpendUsd: "1.00" }, { status: "unknown", basis: "none", source: "x" });
    expect(unknown).toMatchObject({ code: "POLICY_DENIED", data: { rule: "outcome_unknown_cost" } });
  });
});

describe("every entry point refuses a malformed contract the same way, before anything runs", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "vibe-outcome-parse-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("validate, estimate, prepare and execute give the same usage error and write nothing", async () => {
    const request = {
      operation: "image.generate",
      params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png" },
      outcome: { requirements: { durationSeconds: { min: 1 } } },
    };
    const ctx = { cwd, via: "cli" as const, stateDir: join(cwd, "state") };
    const results = [await validateOperation(request, ctx), await estimateOperation(request, ctx), await prepareOperation(request, ctx), await executeOperation(request, ctx)];
    const failures = results.map((result) => {
      if (result.ok) throw new Error("expected a refusal");
      return result.failure;
    });
    for (const failure of failures) expect(failure).toEqual(failures[0]);
    expect(failures[0].code).toBe("USAGE_ERROR");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("operation execute refuses more than one attempt and names vibe job submit", async () => {
    const result = await executeOperation(
      { operation: "image.generate", params: { provider: "mock", prompt: "x", width: 8, height: 8, output: "x.png" }, outcome: { attempts: { max: 2 } } },
      { cwd, via: "cli", stateDir: join(cwd, "state") },
    );
    if (result.ok) throw new Error("expected a refusal");
    expect(result.failure.code).toBe("USAGE_ERROR");
    expect(result.failure.suggestion).toContain("vibe job submit");
    expect(readdirSync(cwd)).toEqual([]);
  });
});
