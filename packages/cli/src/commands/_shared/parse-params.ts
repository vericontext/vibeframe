/**
 * `--params` for the execution contract commands (`vibe operation execute`,
 * `vibe job submit`): a JSON object given as a string on the command line,
 * or an object merged from `--stdin`. Anything else exits with a usage error.
 */

import { exitWithError, usageError } from "../output.js";

export function parseParams(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      exitWithError(
        usageError(
          `--params is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
          `Pass a JSON object, e.g. --params '{"input":"in.png","width":320,"height":180,"output":"out.png"}'.`,
        ),
      );
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    exitWithError(usageError("--params must be a JSON object.", "Run `vibe capability list --json` for each operation's parameters."));
  }
  return value as Record<string, unknown>;
}
