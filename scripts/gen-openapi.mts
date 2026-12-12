/**
 * Generate `packages/cli/schemas/api/openapi.json` from the execution API's
 * route table (`packages/cli/src/api/routes.ts`), the same table the
 * runtime's HTTP server dispatches from. Run from the repo root:
 *
 *     pnpm gen:openapi          # write the document
 *     pnpm gen:openapi --check  # exit 1 if the committed file is stale (CI)
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { renderOpenApi } from "../packages/cli/src/api/openapi.js";
import { routes } from "../packages/cli/src/api/routes.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_PATH = resolve(REPO_ROOT, "packages/cli/schemas/api/openapi.json");

const fresh = renderOpenApi(routes);

if (process.argv.slice(2).includes("--check")) {
  const existing = existsSync(OUT_PATH) ? readFileSync(OUT_PATH, "utf-8") : "";
  if (existing === fresh) {
    console.log(`packages/cli/schemas/api/openapi.json is up-to-date (${fresh.length} chars).`);
    process.exit(0);
  }
  console.error("packages/cli/schemas/api/openapi.json is out of date. Run `pnpm gen:openapi` and commit the result.");
  process.exit(1);
}

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, fresh);
console.log(`Wrote ${OUT_PATH} (${fresh.length} chars).`);
