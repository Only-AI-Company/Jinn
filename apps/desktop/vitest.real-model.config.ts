import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

/**
 * Layer 4: real-model autonomous acceptance — `pnpm run test:real-model` (in `apps/desktop`), with a
 * key given to the run on purpose (`JINN_REAL_MODEL_API_KEY` or `JINN_REAL_MODEL_KEY_FILE`).
 *
 * The real app, launched the way every acceptance launch is (its own user-data directory, `~/.jinn`
 * and HOME, a mock keychain), with the model the person's Jinn is set to. Nothing is scripted: a
 * scenario states a need in words and reads what the system made of it. The key is never read from
 * the person's vault and the signed development host is never used. Without a key a scenario is
 * reported as skipped, never as passed. Not part of `pnpm test` or `pnpm test:app`.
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
    include: ["tests/real-model/**/*.test.ts"],
    testTimeout: 1_200_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
