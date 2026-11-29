import { defineConfig, configDefaults } from "vitest/config";

// For `vitest` run from this package (`pnpm --filter @solcreek/control-plane
// exec vitest run …`). CI runs the root config's "packages" project instead;
// keep the two in step, so a run from here sees what CI sees.
export default defineConfig({
  test: {
    globals: true,
    // The *-adapter.test.ts files are Bun tests (bun:test, bun:sqlite), run
    // with `bun test`; vitest cannot load them.
    exclude: [...configDefaults.exclude, "src/local/*-adapter.test.ts"],
  },
});
