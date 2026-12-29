import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { explainSandboxDenial } from "../src/main/safety/sandboxDenial";
import { findDeniedExecLabel, getDeniedExecRules } from "../src/main/safety/pathPolicy";
import {
  buildWorkspaceSeatbeltProfile,
  isMacOsSandboxAvailable,
  wrapCommandInSeatbelt,
} from "../src/main/safety/seatbeltSandbox";

const execFileAsync = promisify(execFile);

interface ShellResult {
  readonly ok: boolean;
  readonly output: string;
}

/** Runs a command exactly as the agent's bash tool would: inside the Seatbelt profile, through a login zsh. */
async function runSandboxed(command: string, cwd: string): Promise<ShellResult> {
  const wrapped = wrapCommandInSeatbelt(command, [cwd]);
  try {
    const { stdout, stderr } = await execFileAsync("/bin/zsh", ["-lc", wrapped], { cwd });
    return { ok: true, output: `${stdout}\n${stderr}` };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return { ok: false, output: `${err.stdout ?? ""}\n${err.stderr ?? ""}` };
  }
}

describe("Denied system tools: one policy table drives the kernel profile and the hint", () => {
  const workspace = mkdtempSync(join(tmpdir(), "jinn-v2-denied-exec-"));
  const context = { cwd: workspace, workspaces: [workspace] };
  afterAll(() => rmSync(workspace, { recursive: true, force: true }));

  it("derives the profile's mach, exec and read-data rules from the same table the hint reads", () => {
    const profile = buildWorkspaceSeatbeltProfile([workspace], "/Users/policy-probe", { closeOtherHome: true });
    // Under another HOME, Spotlight is closed with the account's home: its index names what is there.
    expect(profile).toContain(
      '(deny mach-lookup\n  (global-name "com.apple.SecurityServer")\n  (global-name "com.apple.metadata.mds")\n  (global-name "com.apple.metadata.mds.spotlight")\n)',
    );
    for (const rule of getDeniedExecRules()) {
      for (const path of rule.resolvedPaths) {
        expect(profile).toContain("(deny process-exec\n");
        expect(profile).toContain(`(literal "${path}")`);
      }
    }
    // Denied tools appear twice: unreadable as data (cannot be copied), unexecutable.
    expect(profile.match(/\(literal "\/usr\/bin\/security"\)/g)).toHaveLength(2);
    // Ordering that makes last-match-wins hold: protected writes come last.
    expect(profile.lastIndexOf("(deny file-write*")).toBeGreaterThan(profile.lastIndexOf("(allow file-write*"));
    expect(findDeniedExecLabel("/usr/bin/security")).toBe("钥匙串工具 security");
    expect(findDeniedExecLabel("git")).toBeUndefined();
    expect(findDeniedExecLabel("/Users/someone/notes/security")).toBeUndefined();
  });

  // Each row must fail *because the kernel refused it*, and the refusal must be explained by name.
  const denied: ReadonlyArray<readonly [string, string]> = [
    ["security find-generic-password -s jinn-probe-nonexistent", "钥匙串工具 security"],
    ["sudo -n true", "提权工具 sudo"],
    ["osascript -e 'return 1'", "自动化脚本 osascript"],
    ["automator --version", "自动化工具 automator"],
    ["shortcuts help", "快捷指令 shortcuts"],
    ["open -h", "启动应用与文件的 open"],
    ["launchctl list", "登录项与守护进程的 launchctl"],
  ];

  for (const [command, label] of denied) {
    it(`blocks \`${command}\` and names it as ${label}`, async () => {
      if (!isMacOsSandboxAvailable()) return;
      const result = await runSandboxed(command, workspace);
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/operation not permitted/i);
      const hint = explainSandboxDenial(result.output, context);
      expect(hint).toContain(`拒绝运行「${label}」`);
    });
  }

  // The kernel matches the on-disk path, so how the tool is reached does not matter — and each
  // shell wording still resolves to the same named hint.
  const reach: ReadonlyArray<readonly [string, string]> = [
    ["exec sudo -n true", "提权工具 sudo"],
    ["/usr/bin/sudo -n true", "提权工具 sudo"],
    ["env sudo -n true", "提权工具 sudo"],
    ["env open -h", "启动应用与文件的 open"],
  ];
  for (const [command, label] of reach) {
    it(`blocks \`${command}\` and still names ${label}`, async () => {
      if (!isMacOsSandboxAvailable()) return;
      const result = await runSandboxed(command, workspace);
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/operation not permitted/i);
      expect(explainSandboxDenial(result.output, context)).toContain(`拒绝运行「${label}」`);
    });
  }

  it("does not blame the tool for an unrelated user file that merely shares its name", async () => {
    if (!isMacOsSandboxAvailable()) return;
    // Outside every allowed root (the temp dir itself is allowed by the profile), removed if ever written.
    const outside = join(process.env.HOME ?? "/Users", `.jinn-sbx-probe-security-${Date.now()}`);
    try {
      const result = await runSandboxed(`echo x > ${outside}`, workspace);
      expect(result.ok).toBe(false);
      const hint = explainSandboxDenial(result.output, context);
      expect(hint).toContain("拒绝访问");
      expect(hint).toContain("工作目录之外");
      expect(hint).not.toContain("拒绝运行");
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it("makes a denied tool unreadable as data, so it cannot be copied into the workspace", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const result = await runSandboxed("cp /usr/bin/security ./security-copy", workspace);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/operation not permitted/i);
    // The path is the tool: the hint names the tool, not a "write" refusal.
    expect(explainSandboxDenial(result.output, context)).toContain("拒绝运行「钥匙串工具 security」");
  });

  it("leaves ordinary development commands untouched", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const git = await runSandboxed("git --version", workspace);
    expect(git.ok).toBe(true);
    const node = await runSandboxed(`${process.execPath} -e "process.stdout.write('node-ok')"`, workspace);
    expect(node.ok).toBe(true);
    expect(node.output).toContain("node-ok");
    const write = await runSandboxed("echo written > inside.txt && cat inside.txt", workspace);
    expect(write.ok).toBe(true);
    expect(write.output).toContain("written");
  });
});

describe("Sandbox refusal hints (three parts: what, what instead, what is safe)", () => {
  const home = "/Users/hint-probe";
  const project = `${home}/project`;
  const context = { cwd: project, workspaces: [project] };
  // The policy builds its protected paths from the live home directory, so point it at the probe home.
  const realHome = process.env.HOME;
  beforeAll(() => {
    process.env.HOME = home;
  });
  afterAll(() => {
    process.env.HOME = realHome;
  });

  it("names the denied tool for an exec refusal", () => {
    const hint = explainSandboxDenial("zsh: operation not permitted: security", context);
    expect(hint).toContain("拒绝运行「钥匙串工具 security」");
    expect(hint).toContain("请改用受管工具");
    expect(hint).toContain("本机没有任何改动");
  });

  it("classifies a protected write from the zsh redirect wording", () => {
    const hint = explainSandboxDenial(`zsh: operation not permitted: ${home}/.zshrc`, context);
    expect(hint).toContain("拒绝写入");
    expect(hint).toContain(".zshrc");
    expect(hint).toContain("受保护目录");
  });

  it("classifies a credential read from the `cat` wording", () => {
    const hint = explainSandboxDenial(`cat: ${home}/.ssh/id_ed25519: Operation not permitted`, context);
    expect(hint).toContain("拒绝读取");
    expect(hint).toContain("凭据隔离");
  });

  it("classifies a write outside the workspace from the python wording", () => {
    // Reading and writing are told apart only where the policy says so; here it says neither.
    const hint = explainSandboxDenial(
      `PermissionError: [Errno 1] Operation not permitted: '${home}/Desktop/out.txt'`,
      context,
    );
    expect(hint).toContain("拒绝访问");
    expect(hint).toContain("out.txt");
    expect(hint).toContain("工作目录之外");
  });

  it("classifies a write outside the workspace from the node wording", () => {
    const hint = explainSandboxDenial(`EPERM: operation not permitted, open '${home}/Desktop/out.txt'`, context);
    expect(hint).toContain("拒绝访问");
    expect(hint).toContain("out.txt");
    expect(hint).toContain("工作目录之外");
  });

  it("reads the python wording without mistaking the quoted path for a program", () => {
    const hint = explainSandboxDenial(
      `PermissionError: [Errno 1] Operation not permitted: '${home}/.aws/credentials'`,
      context,
    );
    expect(hint).toContain("拒绝读取");
    expect(hint).toContain(".aws/credentials");
  });

  it("never blames a path from unrelated output lines", () => {
    const hint = explainSandboxDenial(
      [`cwd=${home}/.ssh`, "compiling…", "zsh: operation not permitted: sudo"].join("\n"),
      context,
    );
    expect(hint).toContain("提权工具 sudo");
  });

  it("names the tool when a wrapper reports it without a path", () => {
    const hint = explainSandboxDenial("env: sudo: Operation not permitted", context);
    expect(hint).toContain("拒绝运行「提权工具 sudo」");
  });

  it("resolves a relative path against the command's directory", () => {
    const outside = explainSandboxDenial("zsh: operation not permitted: ../outside.txt", context);
    expect(outside).toContain("../outside.txt");
    expect(outside).toContain("工作目录之外");
  });

  it("does not call a refused file a missing program, or an authorized directory unbound", () => {
    // A real file in a real workspace: a bare relative name is only known to be a file when it exists.
    const workspace = mkdtempSync(join(tmpdir(), "jinn-v2-denial-hint-"));
    try {
      writeFileSync(join(workspace, "notes.md"), "x");
      const hint = explainSandboxDenial("PermissionError: [Errno 1] Operation not permitted: 'notes.md'", {
        cwd: workspace,
        workspaces: [workspace],
      });
      expect(hint).toContain("notes.md");
      expect(hint).toContain("在授权目录内");
      expect(hint).not.toContain("不存在");
      expect(hint).not.toContain("先在输入栏绑定");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("does not take the `open` call in the node wording for the tool `open`", () => {
    const hint = explainSandboxDenial(`EPERM: operation not permitted, open '/private/etc/hosts'`, context);
    expect(hint).toContain("拒绝访问");
    expect(hint).not.toContain("启动应用与文件的 open");
  });

  it("names a denied tool reached as a file path instead of calling it a write", () => {
    const hint = explainSandboxDenial("cp: /usr/bin/security: Operation not permitted", context);
    expect(hint).toContain("拒绝运行「钥匙串工具 security」");
    expect(hint).toContain("不能被读取或复制");
  });

  it("recognizes a keychain client that cannot reach the keychain from the sandbox", () => {
    const hint = explainSandboxDenial("git: 'https://example.com/a.git/': failed to get: -50", context);
    expect(hint).toContain("钥匙串");
    expect(hint).toContain("右侧终端");
  });

  it("a bare word that is neither a tool nor a file is reported as refused, never as missing", () => {
    const hint = explainSandboxDenial("zsh: operation not permitted: launchctl-fix", context);
    expect(hint).toContain("拒绝执行「launchctl-fix」");
    expect(hint).not.toContain("不存在");
  });

  it("says nothing when the kernel did not refuse anything", () => {
    expect(explainSandboxDenial("Command exited with code 1", context)).toBeUndefined();
    expect(explainSandboxDenial("", context)).toBeUndefined();
  });
});
