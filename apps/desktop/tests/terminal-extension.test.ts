import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyTerminalCommand } from "../../../packages/pi-ext-terminal/src/risk";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { UserTerminalManager } from "../src/main/terminal/userTerminalManager";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("@jinn/pi-ext-terminal: Seatbelt PTY, @xterm/headless clean reading & strict owner isolation", () => {
  it("classifies outward shell commands under Redline 2 while keeping local dev servers unrestricted", () => {
    expect(classifyTerminalCommand("pnpm dev").irreversibleOutward).toBe(false);
    expect(classifyTerminalCommand("python3 -m http.server 8765").irreversibleOutward).toBe(false);
    expect(classifyTerminalCommand("curl -X POST http://127.0.0.1:3000/api").irreversibleOutward).toBe(false);

    expect(classifyTerminalCommand("git push origin main").irreversibleOutward).toBe(true);
    expect(classifyTerminalCommand("npm publish").irreversibleOutward).toBe(true);
    expect(classifyTerminalCommand("vercel deploy --prod").irreversibleOutward).toBe(true);
    expect(classifyTerminalCommand("curl -X POST https://api.example.com/v1/send -d '{}'").irreversibleOutward).toBe(true);
  });

  it("fails closed when workspace is missing or cwd escapes authorized directories", () => {
    const root = makeTempDir("jinn-term-fc-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const manager = new UserTerminalManager();
    try {
      expect(() =>
        manager.createAgentTerminal({ threadId: "thr-1", cwd: allowed, workspaces: [] }),
      ).toThrow("当前执行没有有效文件授权");
      expect(() =>
        manager.createAgentTerminal({ threadId: "thr-1", cwd: outside, workspaces: [allowed] }),
      ).toThrow("不在当前对话授权工作目录范围内");
    } finally {
      manager.dispose();
    }
  });

  it("runs an explicitly trusted Full Access PTY and closes it without closing the user's terminal", async () => {
    if (process.platform !== "darwin") return;
    const cwd = makeTempDir("jinn-term-full-");
    const manager = new UserTerminalManager();
    try {
      const user = manager.create({ cwd, title: "Personal" });
      const term = manager.createAgentTerminal({
        threadId: "thr-full", cwd, workspaces: ["/"], fullLocalExecution: true,
        command: "/usr/bin/osascript -e 'return 19473'; sleep 10",
      });
      expect(term.sandboxed).toBe(false);
      const result = await manager.waitAgentTerminal("thr-full", term.id, { pattern: "19473", timeoutMs: 5000 });
      expect(result.tail).toContain("19473");
      expect(result.tail).not.toMatch(/operation not permitted/i);
      manager.stopFullAccessTerminals();
      expect(manager.listAgentTerminals("thr-full")).toHaveLength(0);
      expect(manager.list().some(t => t.id === user.id)).toBe(true);
    } finally { manager.dispose(); }
  }, 15_000);

  it("keeps user-opened personal terminals 100% invisible and unwritable to Agents (and isolates threads)", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const cwd = makeTempDir("jinn-term-iso-");
    const manager = new UserTerminalManager();
    try {
      const userTerm = manager.create({ cwd, title: "My Private Shell" });
      expect(userTerm.owner).toBe("user");
      expect(userTerm.sandboxed).toBe(false);

      const agentTerm = manager.createAgentTerminal({
        threadId: "thr-A",
        cwd,
        workspaces: [cwd],
        command: "echo AGENT_ONLY && sleep 5",
        title: "Agent Sandbox",
      });
      expect(agentTerm.sandboxed).toBe(true);

      // Agent listing NEVER includes the user's personal terminal or another thread's terminal
      expect(manager.listAgentTerminals("thr-A").map((t) => t.id)).toEqual([agentTerm.id]);
      expect(manager.listAgentTerminals("thr-B")).toEqual([]);

      // Agent CANNOT read, write, wait on, or stop the user's terminal
      await expect(manager.readAgentTerminal("thr-A", userTerm.id)).rejects.toThrow("不能读写用户手动打开的本机终端");
      expect(() => manager.writeAgentTerminal("thr-A", userTerm.id, "id", true)).toThrow("不能读写用户手动打开的本机终端");
      await expect(manager.waitAgentTerminal("thr-A", userTerm.id, { timeoutMs: 500 })).rejects.toThrow("不能读写用户手动打开的本机终端");
      await expect(manager.stopAgentTerminal("thr-A", userTerm.id)).rejects.toThrow("不能读写用户手动打开的本机终端");

      // Thread B CANNOT touch Thread A's terminal
      await expect(manager.readAgentTerminal("thr-B", agentTerm.id)).rejects.toThrow("未找到属于当前对话的受管终端");

      await manager.stopAgentTerminal("thr-A", agentTerm.id);
    } finally {
      manager.dispose();
    }
  }, 15_000);

  it("runs a real Seatbelt-sandboxed PTY, strips ANSI via @xterm/headless, enforces kernel write boundary, and frees ports on stop", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const root = makeTempDir("jinn-term-real-");
    const allowed = join(root, "workspace");
    mkdirSync(allowed, { recursive: true });
    // Note: tmpdir() lives under /var/folders (allowed temp scratch), so probe a path in $HOME.
    const homeEscapeTarget = join(process.env.HOME ?? "/Users", `.jinn-seatbelt-pty-probe-${Date.now()}`);

    const manager = new UserTerminalManager();
    try {
      // 1. ANSI color + carriage-return overwrite + Seatbelt kernel write & exec denial inside real PTY
      const checkCmd = [
        `printf '\\033[32mSTEP 1/2...\\r\\033[1;34mCLEAN_XTERM_OK\\033[0m\\n'`,
        `echo ALLOWED_DATA > "${join(allowed, "inside.txt")}"`,
        `(echo ESCAPE > "${homeEscapeTarget}" 2>/dev/null && echo ESCAPE_SUCCEEDED || echo SEATBELT_BLOCKED_WRITE)`,
        `(/usr/bin/security list-keychains >/dev/null 2>&1 && echo EXEC_ESCAPED || echo SEATBELT_BLOCKED_SECURITY)`,
      ].join("; ");

      const term1 = manager.createAgentTerminal({
        threadId: "thr-real",
        cwd: allowed,
        workspaces: [allowed],
        command: checkCmd,
        title: "Sandbox Verify",
      });
      const done1 = await manager.waitAgentTerminal("thr-real", term1.id, { timeoutMs: 10_000 });
      expect(done1.reason).toBe("exited");
      expect(done1.tail).toContain("CLEAN_XTERM_OK");
      expect(done1.tail).toContain("SEATBELT_BLOCKED_WRITE");
      expect(done1.tail).toContain("SEATBELT_BLOCKED_SECURITY");
      expect(done1.tail).not.toContain("ESCAPE_SUCCEEDED");
      expect(done1.tail).not.toContain("EXEC_ESCAPED");
      // Official @xterm/headless output must contain zero raw ANSI escape sequences
      expect(done1.tail).not.toContain("\x1b[");
      expect(readFileSync(join(allowed, "inside.txt"), "utf8").trim()).toBe("ALLOWED_DATA");
      expect(existsSync(homeEscapeTarget)).toBe(false);

      // 2. Long-running server in Seatbelt PTY -> terminal_wait pattern -> HTTP probe -> terminal_stop frees port!
      const port = await pickFreePort();
      const srvTerm = manager.createAgentTerminal({
        threadId: "thr-real",
        cwd: allowed,
        workspaces: [allowed],
        command: `python3 -u -m http.server ${port} --bind 127.0.0.1`,
        title: "Local Preview Server",
      });
      const ready = await manager.waitAgentTerminal("thr-real", srvTerm.id, {
        pattern: `Serving HTTP on 127\\.0\\.0\\.1 port ${port}`,
        timeoutMs: 10_000,
      });
      expect(ready.matched).toBe(true);
      expect(ready.reason).toBe("matched");

      const resp = await fetch(`http://127.0.0.1:${port}/inside.txt`);
      expect(resp.status).toBe(200);
      expect((await resp.text()).trim()).toBe("ALLOWED_DATA");

      const stopped = await manager.stopAgentTerminal("thr-real", srvTerm.id);
      expect(stopped.stopped).toBe(true);

      // Process group must be completely terminated so HTTP connection fails immediately
      await expect(fetch(`http://127.0.0.1:${port}/inside.txt`)).rejects.toThrow();
    } finally {
      manager.dispose();
      rmSync(homeEscapeTarget, { force: true });
    }
  }, 25_000);
});
