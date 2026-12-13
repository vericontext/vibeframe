/**
 * A counted mock semantic evaluator for tests: deterministic, local and
 * free, with a verdict the test chooses, and a count of every call, so a
 * test can show the evaluator never ran (a deterministic verdict failed)
 * or that its failing verdict made no further provider submission.
 *
 * It registers under its own id (`registerSemanticEvaluator`), so an
 * outcome contract selects it with `{ "semantic": { "evaluator": <id> } }`;
 * `unregister()` removes it again.
 */

import { registerSemanticEvaluator, type SemanticEvaluator, type SemanticInput, type SemanticJudgement } from "../execution/semantic.js";

export interface CountedEvaluator {
  /** The id a contract selects it by. */
  id: string;
  /** Every input it was called with, in order. */
  calls: SemanticInput[];
  /** Remove it from the registry. */
  unregister(): void;
}

export interface CountedEvaluatorOptions {
  /** Default `counted`. */
  id?: string;
  /** The verdict every call returns. Default `passed`. */
  verdict?: "passed" | "failed";
}

/** Register a counted evaluator that returns `verdict` on every artifact. */
export function registerCountedEvaluator(options: CountedEvaluatorOptions = {}): CountedEvaluator {
  const id = options.id ?? "counted";
  const verdict = options.verdict ?? "passed";
  const calls: SemanticInput[] = [];
  const evaluator: SemanticEvaluator = {
    id,
    version: "1",
    probabilistic: true,
    limitations: ["A test double: its verdict is fixed by the test, not read from the artifact."],
    async evaluate(input): Promise<SemanticJudgement> {
      calls.push(input);
      return {
        verdict,
        score: verdict === "passed" ? 1 : 0,
        issues: verdict === "passed" ? [] : [{ severity: "error", code: "COUNTED_FAILED", message: "The counted evaluator was told to fail." }],
        evidence: [`artifact sha256 ${input.artifact.hash.value}`, `call ${calls.length}`],
      };
    },
  };
  const unregister = registerSemanticEvaluator(evaluator);
  return { id, calls, unregister };
}
