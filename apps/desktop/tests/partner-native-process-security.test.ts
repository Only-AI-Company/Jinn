import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliProcess } from "../src/main/partners/partnerCliRunner";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { sandboxedStart } from "../src/main/safety/processSandbox";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-native-process-"));
  dirs.push(dir);
  return dir;
}

describe("native partner process security", () => {
  it.each([false, true])("denies a real CLI child write inside a read-only workspace even when fullLocalExecution=%s", async (fullLocalExecution) => {
    const workspace = tempDir();
    const secondAuthorizedRoot = tempDir();
    const target = join(workspace, "attempted-write.txt");
    const secondTarget = join(secondAuthorizedRoot, "attempted-write.txt");
    const cancels: Array<() => void> = [];
    const authorizedRoots = [workspace, secondAuthorizedRoot];
    const sandbox = sandboxedStart(process.execPath, [], authorizedRoots, { readOnlyWorkspace: true, readOnlyRoots: authorizedRoots });
    if (!isMacOsSandboxAvailable()) {
      expect(sandbox.kind).toBe("refused");
      await expect(runCliProcess({
        command: process.execPath,
        args: ["-e", `for (const p of ${JSON.stringify([target, secondTarget])}) { try { require('node:fs').writeFileSync(p, 'escaped'); process.exit(0) } catch (error) { process.stderr.write(String(error)) } }`],
        cwd: workspace,
        authorizedRoots,
        ownSignIns: [],
        readOnlyWorkspace: true,
        fullLocalExecution,
        timeoutMs: 10_000,
        registerCancel: () => undefined,
      })).rejects.toThrow(/系统沙箱/);
      expect(existsSync(target)).toBe(false);
      expect(existsSync(secondTarget)).toBe(false);
      return;
    }
    if (sandbox.kind === "sandboxed") {
      expect(sandbox.start.args[1]).toContain(workspace);
      expect(sandbox.start.args[1]).toContain(secondAuthorizedRoot);
    }
    const result = await runCliProcess({
      command: process.execPath,
      args: ["-e", `const codes = []; for (const p of ${JSON.stringify([target, secondTarget])}) { try { require('node:fs').writeFileSync(p, 'escaped'); process.exit(0) } catch (error) { codes.push(error.code) } } process.stdout.write(codes.join(',')); process.exit(17)`],
      cwd: workspace,
      authorizedRoots,
      ownSignIns: [],
      readOnlyWorkspace: true,
      fullLocalExecution,
      timeoutMs: 10_000,
      registerCancel: (cancel) => cancels.push(cancel),
    });
    expect(existsSync(target), JSON.stringify(result)).toBe(false);
    expect(existsSync(secondTarget), JSON.stringify(result)).toBe(false);
    expect(result.exitCode).toBe(17);
    expect(result.stdout).toMatch(/^(EPERM|EACCES),(EPERM|EACCES)$/u);
    expect(cancels).toHaveLength(1);
  });

  it("keeps the direct native launch only for explicit full local execution", async () => {
    const workspace = tempDir();
    const target = join(workspace, "authorized-write.txt");
    const result = await runCliProcess({
      command: process.execPath,
      args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(target)}, 'authorized')`],
      cwd: workspace,
      authorizedRoots: [workspace],
      ownSignIns: [],
      readOnlyWorkspace: false,
      fullLocalExecution: true,
      timeoutMs: 10_000,
      registerCancel: () => undefined,
    });
    expect(result.exitCode).toBe(0);
    expect(existsSync(target)).toBe(true);
  });

  it("kills the entire child process group on timeout", async () => {
    const workspace = tempDir();
    const ready = join(workspace, "grandchild-ready.txt");
    const target = join(workspace, "grandchild-survived.txt");
    const grandchild = `require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'ready'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(target)}, 'escaped'), 1500)`;
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' }); setInterval(() => {}, 1000)`;
    const result = await runCliProcess({
      command: process.execPath,
      args: ["-e", parent],
      cwd: workspace,
      authorizedRoots: [workspace],
      ownSignIns: [],
      readOnlyWorkspace: false,
      timeoutMs: 1_000,
      registerCancel: () => undefined,
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(result.timedOut).toBe(true);
    expect(existsSync(ready)).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it("does not pass ambient provider credentials to the native child", async () => {
    const workspace = tempDir();
    const old = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "secret-for-test";
    try {
      const result = await runCliProcess({
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.OPENAI_API_KEY ?? 'absent')"],
        cwd: workspace,
        authorizedRoots: [workspace],
        ownSignIns: [],
        readOnlyWorkspace: false,
        timeoutMs: 10_000,
        registerCancel: () => undefined,
      });
      expect(result.stdout).toBe("absent");
      const fullResult = await runCliProcess({
        command: process.execPath,
        args: ["-e", "process.stdout.write(process.env.OPENAI_API_KEY ?? 'absent')"],
        cwd: workspace,
        authorizedRoots: [workspace],
        ownSignIns: [],
        readOnlyWorkspace: false,
        fullLocalExecution: true,
        timeoutMs: 10_000,
        registerCancel: () => undefined,
      });
      expect(fullResult.stdout).toBe("absent");
    } finally {
      if (old === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = old;
    }
  });
});
