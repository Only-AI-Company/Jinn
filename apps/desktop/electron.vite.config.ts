import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: {
    resolve: {
      alias: {
        "@shared": resolve(import.meta.dirname, "src/shared"),
        "@jinn/host-sdk": resolve(import.meta.dirname, "../../packages/host-sdk/src/index.ts"),
      },
    },
    build: {
      externalizeDeps: true,
    },
  },
  preload: {
    resolve: {
      alias: {
        "@shared": resolve(import.meta.dirname, "src/shared"),
        "@jinn/host-sdk": resolve(import.meta.dirname, "../../packages/host-sdk/src/index.ts"),
      },
    },
    build: {
      externalizeDeps: true,
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/preload/index.ts"),
        },
        output: {
          format: "cjs",
          entryFileNames: "[name].cjs",
        },
      },
    },
  },
  renderer: {
    resolve: {
      alias: {
        "@": resolve(import.meta.dirname, "src/renderer/src"),
        "@shared": resolve(import.meta.dirname, "src/shared"),
        "@jinn/host-sdk": resolve(import.meta.dirname, "../../packages/host-sdk/src/index.ts"),
      },
    },
    plugins: [react(), tailwindcss()],
  },
});
