import { resolve } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@shared": resolve(import.meta.dirname, "src/shared"),
      "@": resolve(import.meta.dirname, "src/renderer/src"),
      "@jinn/host-sdk": resolve(import.meta.dirname, "../../packages/host-sdk/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    // Real SQLite + atomic fsyncSync writes across 200+ parallel test files can exceed 5s under APFS I/O contention.
    testTimeout: 15_000,
    include: ["tests/**/*.test.ts"],
    // A test that passes while the code under it reports an error is not green: see the file for why and how to expect one.
    setupFiles: ["./tests/helpers/strictLogs.ts"],
    // Driving the real app is its own suite (`pnpm test:app`), and real-model autonomous acceptance is `pnpm --filter @jinn/desktop run test:real-model`.
    exclude: [...configDefaults.exclude, "tests/acceptance/**", "tests/real-model/**"],
  },
});
