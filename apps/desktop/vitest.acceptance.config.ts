import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * The acceptance suite (`pnpm test:app`): the real app, built, launched in an isolated profile on a
 * real Electron window, driven through its real interface. One file at a time — they each start an app.
 */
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
    setupFiles: ["./tests/acceptance/harness/checkScripts.ts"],
    include: ["tests/acceptance/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
