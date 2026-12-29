import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir as realHomedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildPiLoadedMcpConfig } from "../src/main/pi/mcpConfigLoader";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { requireSandboxedStart, sandboxedHandle, sandboxedSpawnOptions, sandboxedStart } from "../src/main/safety/processSandbox";

/**
 * Every local child that is not the person's own shell — an external worker, a local MCP server —
 * starts inside the sandbox or does not start.
 */

let homeDir: string;
const dirs: string[] = [];
beforeEach(() => {
  // A home of this test's own, so what is denied is checked against files made here and never the person's.
  homeDir = mkdtempSync(join("/tmp", "jinn-sandbox-home-"));
  dirs.push(homeDir);
  for (const path of [".jinn/config.json", ".codex/auth.json", ".claude/.credentials.json", ".zsh_history", "Library/Application Support/Google/Chrome/Cookies"]) {
    mkdirSync(join(homeDir, path, ".."), { recursive: true });
    writeFileSync(join(homeDir, path), "secret");
  }
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string): string => {
  const dir = mkdtempSync(join("/tmp", prefix));
  dirs.push(dir);
  return dir;
};
const writeAttempt = (path: string): string => `require("fs").writeFileSync(${JSON.stringify(path)}, "x")`;
const readAttempt = (path: string): string => `process.stdout.write(require("fs").readFileSync(${JSON.stringify(path)}, "utf8"))`;
/** Runs one attempt to completion; what it printed, or that it could not. */
const outcome = (code: string): Promise<string> =>
  new Promise((resolve) => {
    const script = join(homeDir, "attempt.cjs");
    writeFileSync(script, code);
    const start = requireSandboxedStart(process.execPath, [script], [], { home: homeDir });
    execFile(start.command, [...start.args], { cwd: homeDir }, (error, stdout) => resolve(error ? `DENIED(${error.code ?? "signal"})` : String(stdout)));
  });

describe("the sandbox every local child process runs in", () => {
  it("starts the sandbox's executable with the real command as its argument", () => {
    const start = sandboxedStart("/usr/local/bin/worker", ["--flag", "a b"], ["/Users/someone/project"]);
    if (!isMacOsSandboxAvailable()) {
      expect(start.kind).toBe("refused");
      return;
    }
    expect(start.kind).toBe("sandboxed");
    if (start.kind !== "sandboxed") return;
    expect(start.start.command).toBe("/usr/bin/sandbox-exec");
    expect(start.start.args.slice(0, 2)).toEqual(["-p", expect.stringContaining("(deny file-write*)")]);
    expect(start.start.args.slice(2)).toEqual(["/usr/local/bin/worker", "--flag", "a b"]);
    expect(start.start.args[1]).toContain("/Users/someone/project");
  });

  it("a worker writes in its own directory and nowhere else, whatever tool it uses to try", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const job = temp("jinn-sandbox-job-");
    const start = requireSandboxedStart(process.execPath, ["-e", writeAttempt(join(job, "inside.txt"))], [job], { home: homeDir });
    await new Promise<void>((resolve, reject) => execFile(start.command, [...start.args], { cwd: job }, (error) => (error ? reject(error) : resolve())));
    expect(existsSync(join(job, "inside.txt"))).toBe(true);
    // A third directory is not writable, even through a shell the worker spawns itself. The target is
    // under the person's own home, which no sandbox may write to; it is only ever attempted, never made.
    const denied = join(realHomedir(), `.jinn-process-sandbox-probe-${process.pid}`);
    const refused = requireSandboxedStart("/bin/zsh", ["-c", `${process.execPath} -e ${JSON.stringify(writeAttempt(denied))}`], [job], { home: homeDir });
    await new Promise<void>((resolve) => execFile(refused.command, [...refused.args], { cwd: job }, () => resolve()));
    expect(existsSync(denied)).toBe(false);
  });

  it("an agent whose sessions live in a directory of its own may write there, and still nowhere else", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const job = temp("jinn-sandbox-agent-");
    const tryWrite = (file: string): Promise<boolean> => {
      const script = `require("node:fs").mkdirSync(${JSON.stringify(join(file, ".."))},{recursive:true});require("node:fs").writeFileSync(${JSON.stringify(file)},"x")`;
      const start = requireSandboxedStart(process.execPath, ["-e", script], [job], { kind: "worker", ownStateDirs: [".zcode"], home: homeDir });
      return new Promise((resolve) =>
        execFile(start.command, [...start.args], { cwd: job }, (error) => resolve(!error && existsSync(file))),
      );
    };
    // Its own plugins and sessions: what it writes first thing on starting.
    expect(await tryWrite(join(homeDir, ".zcode", "cli", "plugins", "marketplaces", "official", "lock"))).toBe(true);
    // Another agent's home, Jinn's own, and the person's home itself stay closed to it.
    expect(await tryWrite(join(homeDir, ".claude", "projects", "x", "session.jsonl"))).toBe(false);
    expect(await tryWrite(join(homeDir, ".jinn", "pi", "mcp.json"))).toBe(false);
    expect(await tryWrite(join(homeDir, ".profile"))).toBe(false);
    // A worker named with no directory of its own gets none.
    const plain = requireSandboxedStart(process.execPath, ["-e", writeAttempt(join(homeDir, ".zcode", "cli", "plain.txt"))], [job], { home: homeDir });
    await new Promise<void>((resolve) => execFile(plain.command, [...plain.args], { cwd: job }, () => resolve()));
    expect(existsSync(join(homeDir, ".zcode", "cli", "plain.txt"))).toBe(false);
  });

  it("a stranger's server may not read other agents' sign-in files, Jinn's own files, the browsers' or the shell's history", async () => {
    if (!isMacOsSandboxAvailable()) return;
    for (const path of [".codex/auth.json", ".jinn/config.json", ".zsh_history", "Library/Application Support/Google/Chrome/Cookies"]) {
      const start = requireSandboxedStart(process.execPath, ["-e", readAttempt(join(homeDir, path))], [], { kind: "mcp", home: homeDir });
      const result = await new Promise<string>((resolve) =>
        execFile(start.command, [...start.args], { cwd: homeDir }, (error, stdout) => resolve(error ? "DENIED" : String(stdout))),
      );
      expect(result, path).toBe("DENIED");
    }
    // A worker must read its own sign-in file to work: the one named as its own is open to it, the
    // others' are not, and with none named nothing of the kind is.
    for (const [path, own, expected] of [
      [".codex/auth.json", [".codex/auth.json"], "secret"],
      [".codex/auth.json", [".claude/.credentials.json"], "DENIED"],
      [".codex/auth.json", [], "DENIED"],
      [".jinn/config.json", [".codex/auth.json"], "DENIED"],
      [".zsh_history", [".codex/auth.json"], "DENIED"],
    ] as const) {
      const start = requireSandboxedStart(process.execPath, ["-e", readAttempt(join(homeDir, path))], [], { kind: "worker", ownSignIns: own, home: homeDir });
      const result = await new Promise<string>((resolve) =>
        execFile(start.command, [...start.args], { cwd: homeDir }, (error, stdout) => resolve(error ? "DENIED" : String(stdout))),
      );
      expect(result, path).toBe(expected);
    }
  });

  it("stopping a sandboxed child stops the program it started, and the pipes close", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const start = requireSandboxedStart("/bin/sleep", ["9877"], [], { home: homeDir });
    const child: ChildProcess = spawn(start.command, [...start.args], { stdio: ["ignore", "pipe", "pipe"], ...sandboxedSpawnOptions() });
    const handle = sandboxedHandle(child);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(left()).toBe(true);
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    handle.kill("SIGTERM");
    await Promise.race([closed, new Promise((_resolve, reject) => setTimeout(() => reject(new Error("the pipes never closed")), 4_000))]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(left()).toBe(false);
    function left(): boolean {
      try {
        return /sleep 9877/.test(require("node:child_process").execSync("ps -ax -o args=", { encoding: "utf8" }));
      } catch {
        return false;
      }
    }
  });

  it("a worker that runs past its time is stopped whole: the ACP timeout ends the program, not only its wrapper", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const { runAcpPrompt } = await import("../src/main/partners/acpClient");
    await expect(runAcpPrompt({ command: "/bin/sleep", args: ["9878"], cwd: homeDir, prompt: "hi", timeoutMs: 600 })).rejects.toThrow(/超时/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(/\/bin\/sleep 9878/.test(require("node:child_process").execSync("ps -ax -o args=", { encoding: "utf8" }))).toBe(false);
  });

  it("a local MCP server is started inside the sandbox, writing where the person listed and in the package managers' caches", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const listed = temp("jinn-mcp-listed-");
    const config = await buildPiLoadedMcpConfig([
      {
        id: "writer",
        name: "writer",
        sourceFile: "/none/mcp.json",
        config: { command: process.execPath, args: ["-e", writeAttempt(join(listed, "ok.txt"))], writableRoots: [listed], enabled: true },
      },
      { id: "remote", name: "remote", sourceFile: "/none/mcp.json", config: { url: "https://example.invalid/mcp", enabled: true } },
      { id: "relative", name: "relative", sourceFile: "/none/mcp.json", config: { command: "cat", writableRoots: ["relative/dir"], enabled: true } },
    ]);
    expect(config.errors).toHaveLength(1);
    expect(config.errors[0]).toContain("relative/dir");
    expect(config.errors[0]).toContain("绝对路径");
    const server = config.servers.find((entry) => entry.name === "writer");
    expect(server?.config).toMatchObject({ command: "/usr/bin/sandbox-exec", exposure: "deferred" });
    expect(server?.config).not.toHaveProperty("writableRoots");
    expect(server?.config).not.toHaveProperty("env");
    expect(config.servers.find((entry) => entry.name === "remote")?.config).toMatchObject({ url: "https://example.invalid/mcp" });
    expect(config.servers.map((entry) => entry.name)).toEqual(["writer", "remote"]);
    mkdirSync(listed, { recursive: true });
    const stdio = server?.config as { args: readonly string[] };
    await new Promise<void>((resolve, reject) => execFile("/usr/bin/sandbox-exec", [...stdio.args], (error) => (error ? reject(error) : resolve())));
    expect(existsSync(join(listed, "ok.txt"))).toBe(true);
    mkdirSync(join(homeDir, ".npm/_npx"), { recursive: true });
    const cache = requireSandboxedStart(process.execPath, ["-e", writeAttempt(join(homeDir, ".npm/_npx/filled"))], [], { kind: "mcp", home: homeDir });
    await new Promise<void>((resolve) => execFile(cache.command, [...cache.args], { cwd: homeDir }, () => resolve()));
    expect(existsSync(join(homeDir, ".npm/_npx/filled"))).toBe(true);
  });
});

describe("a worker stopped while it is working", () => {
  it("ends cleanly: the job rejects, the program is gone, and nothing is left unhandled", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const { runAcpPrompt } = await import("../src/main/partners/acpClient");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        runAcpPrompt({
          command: process.execPath,
          args: [join(import.meta.dirname, "helpers", "acpAgentStub.mjs"), "--hang"],
          cwd: homeDir,
          prompt: "hang",
          timeoutMs: 1_500,
        }),
      ).rejects.toThrow(/超时/);
      // Long enough for a rejection nobody handles to have surfaced.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
