import { configDefaults, defineConfig } from "vitest/config";

/**
 * Tests that drive real Chrome/Hyperframes renders or spawn the built CLI
 * many times. Together they are most of the suite's wall time, so the
 * default `pnpm test` skips them and `pnpm test:integration` runs everything.
 * CI runs them in the `integration` jobs of `.github/workflows/ci.yml`, split
 * in two by wall time; a file added here has to be added to one of them.
 */
const INTEGRATION_TESTS = [
  "src/commands/edit/lottie-overlay.integration.test.ts",
  "src/commands/_shared/scene-lottie.integration.test.ts",
  "src/commands/_shared/scene-render.test.ts",
  "src/commands/ai.test.ts",
  "src/commands/json-stdout-purity.test.ts",
  "src/commands/envelope-snapshots.test.ts",
];

export default defineConfig({
  test: {
    setupFiles: ["../../scripts/vitest-hermetic-env.mts"],
    exclude: process.env.VIBE_TEST_INTEGRATION
      ? configDefaults.exclude
      : [...configDefaults.exclude, ...INTEGRATION_TESTS],
  },
});
