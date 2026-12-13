/**
 * Semantic evaluation of an artifact: off by default, probabilistic when on,
 * and never a reason to submit again.
 *
 * An outcome contract may name an evaluator (`outcome.semantic.evaluator`).
 * It runs only after all four deterministic verdicts passed; otherwise the
 * receipt records `not_performed` with the reason, so a receipt never says
 * both that the content was judged and that it was not. Every result is
 * marked probabilistic and names its evaluator (id and version), its
 * limitations and its evidence. Issues use the review report's issue shape.
 *
 * The only built-in evaluator is `mock`: deterministic, local and free. It
 * does not look at the pixels or the sound; it exists so the contract, the
 * receipt and the tests have a real evaluator to run. A model-backed
 * evaluator is not built.
 */

import type { ReviewIssue } from "../commands/_shared/review-report.js";
import type { Artifact, OperationId } from "./contract.js";

/** One finding of an evaluator, in the review report's issue shape. */
export type SemanticIssue = Pick<ReviewIssue, "severity" | "code" | "message" | "suggestedFix">;

export interface SemanticInput {
  operation: OperationId;
  /** The request's parameters as asked. */
  request: Record<string, unknown>;
  artifact: Artifact;
}

/** What an evaluator found on one artifact. `score` is from 0 to 1. */
export interface SemanticJudgement {
  verdict: "passed" | "failed";
  score: number;
  issues: SemanticIssue[];
  evidence: string[];
}

export interface SemanticEvaluator {
  id: string;
  version: string;
  /** Always true: no evaluator's verdict is a measurement. */
  probabilistic: true;
  limitations: string[];
  evaluate(input: SemanticInput): Promise<SemanticJudgement>;
}

/** The semantic part of an attempt's evaluation, as the receipt records it. */
export interface SemanticRecord {
  status: "not_performed" | "passed" | "failed";
  /** Why it was not performed. */
  reason?: string;
  evaluator?: { id: string; version: string };
  probabilistic?: true;
  /** The lowest score across the artifacts, from 0 to 1. */
  score?: number;
  issues?: SemanticIssue[];
  limitations?: string[];
  evidence?: string[];
}

const MOCK_EVALUATOR: SemanticEvaluator = {
  id: "mock",
  version: "1",
  probabilistic: true,
  limitations: [
    "A deterministic stand-in: it does not look at the pixels or the sound.",
    "It checks only that the artifact is the kind of media the operation makes (it records whether the request has a prompt); its score says nothing about whether the content matches the prompt.",
  ],
  async evaluate({ operation, request, artifact }) {
    const expected = operation === "image.generate" || operation === "media.thumbnail" ? "image" : operation === "video.generate" ? "video" : artifact.mediaType;
    const prompt = typeof request.prompt === "string" ? request.prompt : "";
    const issues: SemanticIssue[] = [];
    if (artifact.mediaType !== expected) {
      issues.push({ severity: "error", code: "MEDIA_KIND_MISMATCH", message: `${operation} should make ${expected}, but the artifact is ${artifact.mediaType}.` });
    }
    return {
      verdict: issues.length === 0 ? "passed" : "failed",
      score: issues.length === 0 ? 1 : 0,
      issues,
      evidence: [`artifact sha256 ${artifact.hash.value}`, `media type ${artifact.mediaType} (${artifact.mimeType})`, `prompt ${prompt.length > 0 ? `${prompt.length} characters` : "absent"}`],
    };
  },
};

const evaluators = new Map<string, SemanticEvaluator>([[MOCK_EVALUATOR.id, MOCK_EVALUATOR]]);

/** The names an outcome contract may give as its evaluator, sorted. */
export function semanticEvaluatorNames(): string[] {
  return [...evaluators.keys()].sort();
}

export function hasSemanticEvaluator(name: string): boolean {
  return evaluators.has(name);
}

export function getSemanticEvaluator(name: string): SemanticEvaluator | undefined {
  return evaluators.get(name);
}

/** Add an evaluator under its id (an embedding application's, or a test's); returns the function that removes it. */
export function registerSemanticEvaluator(evaluator: SemanticEvaluator): () => void {
  if (evaluators.has(evaluator.id)) throw new Error(`A semantic evaluator named "${evaluator.id}" is already registered.`);
  evaluators.set(evaluator.id, evaluator);
  return () => {
    if (evaluators.get(evaluator.id) === evaluator) evaluators.delete(evaluator.id);
  };
}

/**
 * The semantic record of one attempt. `deterministicFailure` names the
 * first deterministic verdict that did not pass (undefined when all
 * passed); the evaluator is not called then, nor when none was selected or
 * there is no artifact.
 */
export async function evaluateSemantic(
  evaluatorName: string | undefined,
  deterministicFailure: string | undefined,
  input: { operation: OperationId; request: Record<string, unknown>; outputs: Artifact[] },
): Promise<SemanticRecord> {
  if (evaluatorName === undefined) return { status: "not_performed", reason: "No semantic evaluator was selected." };
  const evaluator = evaluators.get(evaluatorName);
  if (!evaluator) return { status: "not_performed", reason: `The evaluator "${evaluatorName}" is not registered.` };
  const named = { evaluator: { id: evaluator.id, version: evaluator.version } };
  if (deterministicFailure !== undefined) {
    return { status: "not_performed", reason: `Not run: the ${deterministicFailure} verdict did not pass.`, ...named };
  }
  if (input.outputs.length === 0) return { status: "not_performed", reason: "Not run: the attempt delivered no artifact.", ...named };

  const judgements: SemanticJudgement[] = [];
  for (const artifact of input.outputs) {
    judgements.push(await evaluator.evaluate({ operation: input.operation, request: input.request, artifact }));
  }
  return {
    status: judgements.every((judgement) => judgement.verdict === "passed") ? "passed" : "failed",
    ...named,
    probabilistic: true,
    score: Math.min(...judgements.map((judgement) => judgement.score)),
    issues: judgements.flatMap((judgement) => judgement.issues),
    limitations: [...evaluator.limitations],
    evidence: judgements.flatMap((judgement) => judgement.evidence),
  };
}
