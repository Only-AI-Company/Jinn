import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "vite";
import { electronBinary, electronTestEnvironment } from "./launchApp";

/**
 * Runs a piece of the app's main-process code on real Electron, on its own, with nothing else of the
 * app started: the entry is bundled the way the app's main process is, started with a profile of its
 * own and a mock keychain, and whatever it prints on lines starting with `@@` is handed back.
 */
export interface ElectronRun {
  readonly exitCode: number | null;
  /** Everything the process printed. */
  readonly output: string;
  /** The `@@`-prefixed lines, parsed. */
  readonly notes: Array<Record<string, unknown>>;
}

const appDir = resolve(import.meta.dirname, "../../..");

async function bundle(entry: string, outDir: string): Promise<string> {
  await build({
    configFile: false,
    root: appDir,
    logLevel: "silent",
    // The bridge's WebSocket server is a real dependency; the temp bundle has no node_modules beside it.
    ssr: { noExternal: ["ws"] },
    resolve: {
      alias: {
        "@shared": resolve(appDir, "src/shared"),
        "@jinn/host-sdk": resolve(appDir, "../../packages/host-sdk/src/index.ts"),
      },
    },
    build: {
      ssr: entry,
      outDir,
      emptyOutDir: true,
      minify: false,
      target: "node22",
      rollupOptions: { output: { entryFileNames: "main.mjs", format: "es" } },
    },
  });
  return join(outDir, "main.mjs");
}

export async function runElectronMain(entry: string, env: Record<string, string>, timeoutMs = 120_000): Promise<ElectronRun> {
  const root = mkdtempSync(join(tmpdir(), "jinn-electron-"));
  const outDir = join(root, "out");
  mkdirSync(outDir);
  const main = await bundle(entry, outDir);
  const silentE2E = (env.JINN_E2E_SILENT ?? process.env.JINN_E2E_SILENT ?? "1") !== "0";
  const childEnv: NodeJS.ProcessEnv = {
    ...electronTestEnvironment(process.env),
    JINN_READER_USERDATA: join(root, "user-data"),
    HOME: join(root, "home"),
    JINN_E2E_SILENT: silentE2E ? "1" : "0",
    ...env,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  mkdirSync(join(root, "home"), { recursive: true });
  const child: ChildProcess = spawn(electronBinary(), ["--no-sandbox", "--use-mock-keychain", main], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
  });
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
  const notes = output
    .split("\n")
    .filter((line) => line.startsWith("@@"))
    .map((line) => JSON.parse(line.slice(2)) as Record<string, unknown>);
  rmSync(root, { recursive: true, force: true });
  return { exitCode: child.exitCode, output, notes };
}
