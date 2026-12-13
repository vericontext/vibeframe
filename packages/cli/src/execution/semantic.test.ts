/**
 * Semantic evaluation: off by default, honest when on. Without an
 * evaluator the record is `not_performed`; the deterministic `mock`
 * evaluator's record is marked probabilistic and names its id, version,
 * limitations and evidence; an evaluator is never called once a
 * deterministic verdict failed (counted with a registered evaluator); and
 * the receipts of both cases validate against the committed schema, which
 * refuses a receipt that says both performed and not performed.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ffmpegToolsAvailable } from "../commands/_shared/ffmpeg-gate.js";
import type { Artifact, Receipt } from "./contract.js";
import { executeOperation } from "./execute.js";
import { parseOutcome } from "./outcome.js";
import { evaluateSemantic, getSemanticEvaluator, registerSemanticEvaluator, semanticEvaluatorNames, type SemanticEvaluator } from "./semantic.js";

const SCHEMA = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "execution", "receipt.schema.json");
const validateReceipt = new Ajv2020({ strict: true, allErrors: true }).compile(JSON.parse(readFileSync(SCHEMA, "utf-8")) as Record<string, unknown>);

const ARTIFACT: Artifact = {
  role: "output",
  path: "/work/card.png",
  hash: { algorithm: "sha256", value: "a".repeat(64) },
  bytes: 120,
  mediaType: "image",
  mimeType: "image/png",
  width: 8,
  height: 8,
};
const INPUT = { operation: "image.generate" as const, request: { prompt: "a title card" }, outputs: [ARTIFACT] };

/** An evaluator that counts its calls and fails every artifact. */
function counted(id: string): SemanticEvaluator & { calls: number } {
  const evaluator = {
    id,
    version: "test-1",
    probabilistic: true as const,
    limitations: ["Counts its calls; judges nothing."],
    calls: 0,
    async evaluate() {
      evaluator.calls += 1;
      return { verdict: "failed" as const, score: 0.2, issues: [{ severity: "warning" as const, code: "COUNTED", message: "Counted." }], evidence: ["counted"] };
    },
  };
  return evaluator;
}

describe("semantic evaluation", () => {
  it("is not performed when no evaluator was selected", async () => {
    expect(await evaluateSemantic(undefined, undefined, INPUT)).toEqual({ status: "not_performed", reason: "No semantic evaluator was selected." });
  });

  it("the mock evaluator's record is probabilistic and names its id, version, limitations and evidence", async () => {
    expect(semanticEvaluatorNames()).toContain("mock");
    const mock = getSemanticEvaluator("mock");
    expect(mock).toMatchObject({ id: "mock", version: "1", probabilistic: true });
    const record = await evaluateSemantic("mock", undefined, INPUT);
    expect(record).toMatchObject({ status: "passed", evaluator: { id: "mock", version: "1" }, probabilistic: true, score: 1, issues: [] });
    expect(record.limitations?.length).toBeGreaterThan(0);
    expect(record.limitations).toEqual(mock?.limitations);
    expect(record.evidence).toContain(`artifact sha256 ${"a".repeat(64)}`);
    // Deterministic: the same artifact gives the same record.
    expect(await evaluateSemantic("mock", undefined, INPUT)).toEqual(record);
    // The mock flags an artifact of the wrong kind of media.
    const wrongKind = await evaluateSemantic("mock", undefined, { ...INPUT, outputs: [{ ...ARTIFACT, mediaType: "video", mimeType: "video/mp4" }] });
    expect(wrongKind).toMatchObject({ status: "failed", score: 0, issues: [expect.objectContaining({ code: "MEDIA_KIND_MISMATCH", severity: "error" })] });
  });

  it("calls no evaluator after a deterministic verdict failed, nor without an artifact", async () => {
    const evaluator = counted("counted-skip");
    const unregister = registerSemanticEvaluator(evaluator);
    try {
      for (const verdict of ["execution", "integrity", "technical", "compliance"]) {
        const record = await evaluateSemantic(evaluator.id, verdict, INPUT);
        expect(record).toEqual({ status: "not_performed", reason: `Not run: the ${verdict} verdict did not pass.`, evaluator: { id: evaluator.id, version: "test-1" } });
      }
      expect((await evaluateSemantic(evaluator.id, undefined, { ...INPUT, outputs: [] })).status).toBe("not_performed");
      expect(evaluator.calls).toBe(0);
      const ran = await evaluateSemantic(evaluator.id, undefined, INPUT);
      expect(ran).toMatchObject({ status: "failed", score: 0.2, probabilistic: true });
      expect(evaluator.calls).toBe(1);
    } finally {
      unregister();
    }
    expect(getSemanticEvaluator(evaluator.id)).toBeUndefined();
  });

  it("an unknown evaluator name is a usage error in the contract", () => {
    const parsed = parseOutcome({ semantic: { evaluator: "nobody" } }, "image.generate");
    expect("failure" in parsed && parsed.failure.code).toBe("USAGE_ERROR");
    expect(() => registerSemanticEvaluator({ ...counted("mock") })).toThrow(/already registered/);
  });
});

describe.skipIf(!ffmpegToolsAvailable())("semantic evaluation on receipts", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "vibe-semantic-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  async function run(output: string, outcome: Record<string, unknown>): Promise<Receipt> {
    const result = await executeOperation(
      { operation: "image.generate", params: { provider: "mock", prompt: "a title card", width: 32, height: 18, output }, outcome },
      { cwd, via: "cli", stateDir: join(cwd, "state") },
    );
    if (!result.ok) throw new Error(`${result.failure.code}: ${result.failure.error}`);
    return result.receipt;
  }

  it("a receipt under a contract without an evaluator says not_performed in both places, and validates", async () => {
    const receipt = await run("plain.png", { requirements: { format: "image/png" } });
    expect(receipt.status).toBe("completed");
    expect(receipt.outcome?.semantic).toEqual({ status: "not_performed", reason: "No semantic evaluator was selected." });
    expect(receipt.outcome?.attempts[0].semantic.status).toBe("not_performed");
    expect(receipt.validation.semantic).toEqual({ status: "not-performed" });
    expect(validateReceipt(receipt), JSON.stringify(validateReceipt.errors)).toBe(true);
  });

  it("a receipt with the mock evaluator says performed in both places, and validates", async () => {
    const receipt = await run("judged.png", { requirements: { format: "image/png" }, semantic: { evaluator: "mock" } });
    expect(receipt.status).toBe("completed");
    expect(receipt.outcome?.semantic).toMatchObject({ status: "passed", evaluator: { id: "mock", version: "1" }, probabilistic: true });
    expect(receipt.validation.semantic).toEqual({ status: "performed" });
    expect(validateReceipt(receipt), JSON.stringify(validateReceipt.errors)).toBe(true);

    // The schema refuses a receipt that says both.
    expect(validateReceipt({ ...receipt, validation: { ...receipt.validation, semantic: { status: "not-performed" } } })).toBe(false);
    expect(validateReceipt({ ...receipt, outcome: { ...receipt.outcome, semantic: { status: "not_performed", reason: "x" } } })).toBe(false);
  });

  it("a failing semantic verdict does not change the status, and the evaluator is not called after a deterministic failure", async () => {
    const evaluator = counted("counted-receipt");
    const unregister = registerSemanticEvaluator(evaluator);
    try {
      const judged = await run("counted.png", { semantic: { evaluator: evaluator.id } });
      expect(judged.status).toBe("completed");
      expect(judged.outcome?.semantic).toMatchObject({ status: "failed", score: 0.2 });
      expect(evaluator.calls).toBe(1);

      const unmet = await run("unmet.png", { requirements: { resolution: { width: 64, height: 64 } }, semantic: { evaluator: evaluator.id } });
      expect(unmet.status).toBe("partial");
      expect(unmet.outcome?.semantic).toMatchObject({ status: "not_performed", reason: "Not run: the compliance verdict did not pass." });
      expect(evaluator.calls).toBe(1);
      expect(validateReceipt(unmet), JSON.stringify(validateReceipt.errors)).toBe(true);
    } finally {
      unregister();
    }
  });
});
