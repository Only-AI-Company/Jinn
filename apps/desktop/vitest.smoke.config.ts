import { defineConfig } from "vitest/config";
import acceptance from "./vitest.acceptance.config.ts";

export default defineConfig({
  ...acceptance,
  test: {
    ...acceptance.test,
    include: [
      "tests/acceptance/01-start-and-model.test.ts",
      "tests/acceptance/02-conversation.test.ts",
      "tests/acceptance/04-pages.test.ts",
    ],
  },
});
