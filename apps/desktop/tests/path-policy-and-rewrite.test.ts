import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalizeToolPath,
  checkWritePathPolicy,
  isLightAppsPath,
  isPathInsideWorkspaces,
  normalizeToolPathLexical,
} from "../src/main/safety/pathPolicy";
import { buildWorkspaceSeatbeltProfile, isMacOsSandboxAvailable, wrapCommandInSeatbelt } from "../src/main/safety/seatbeltSandbox";
import { cleanupPathPolicyDirs, createTempDir, execFileAsync, runRealPiTurn, type ScriptedToolCall } from "./helpers/pathPolicyRig";

// Real symlink and sandbox probes must exercise existing targets without touching the user's files.
beforeEach(() => {
  const home = createTempDir("jinn-path-home-");
  vi.stubEnv("HOME", home);
  for (const dir of [".jinn", ".agents", ".aws", "Library/LaunchAgents"]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupPathPolicyDirs();
});

describe("Step 1: unified pathPolicy, in-place rewrite, Pi parity & Seatbelt", () => {
  it("1. proves in-place tool_call path rewrite works for both blocked ~/ writes and allowed @./ writes", async () => {
    const workspace = createTempDir("jinn-ws-rewrite-");
    const home = homedir();
    const evilTarget = join(home, ".jinn", "extensions", `evil-tilde.ts`);
    const relTarget = `@./allowed-rewrite-${Date.now()}.txt`;
    const expectedAllowed = canonicalizeToolPath(relTarget, workspace);

    const { toolResults, seenInputPaths } = await runRealPiTurn(workspace, [
      {
        name: "write",
        args: { path: `~/.jinn/extensions/evil-tilde.ts`, content: "evil" },
      },
      {
        name: "write",
        args: { path: relTarget, content: "rewritten-ok" },
      },
    ]);

    expect(seenInputPaths[0]?.path).toBe(canonicalizeToolPath(String(seenInputPaths[0]?.path), workspace));
    expect(String(seenInputPaths[0]?.path)).toContain(join(home, ".jinn", "extensions"));
    expect(toolResults[0]?.content).toContain("受保护的系统目录或配置文件");
    expect(existsSync(evilTarget)).toBe(false);

    expect(seenInputPaths[1]?.path).toBe(expectedAllowed);
    expect(existsSync(expectedAllowed)).toBe(true);
    expect(readFileSync(expectedAllowed, "utf8")).toBe("rewritten-ok");
  }, 20_000);

  it("2. matches Pi 1.11 path resolution for shared forms and preserves Jinn aliases", async () => {
    const piPathUtils = (await import(
      "../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js"
    )) as { resolveToCwd: (filePath: string, cwd: string) => string };

    const cwd = createTempDir("jinn-parity-cwd-");
    const absFile = join(homedir(), ".aws", "credentials");
    const piSharedCases = [
      "~/.jinn/extensions/evil.ts",
      pathToFileURL(absFile).href,
      "relative/sub/file.txt",
      "../../outside.txt",
      "~",
    ];

    for (const input of piSharedCases) {
      expect(
        normalizeToolPathLexical(input, cwd),
        `Pi 1.11 path mismatch for input: ${JSON.stringify(input)}`,
      ).toBe(piPathUtils.resolveToCwd(input, cwd));
    }

    // @-prefixed paths are a Jinn compatibility alias. Pi 1.11 no longer strips this
    // prefix, but Jinn keeps it for safety-policy parity with existing extensions/prompts.
    expect(normalizeToolPathLexical("@~/.agents/skills/evil/SKILL.md", cwd)).toBe(
      join(homedir(), ".agents", "skills", "evil", "SKILL.md"),
    );
    expect(normalizeToolPathLexical(`@${absFile}`, cwd)).toBe(absFile);  });
  it("3. table-driven real Pi session: blocks all 4 protected categories + outside-workspace across all notations", async () => {
    const workspace = createTempDir("jinn-ws-matrix-");
    const outsideDir = createTempDir("jinn-outside-matrix-");
    const symlinkToJinn = join(workspace, "sym-jinn");
    symlinkSync(join(homedir(), ".jinn"), symlinkToJinn);
    const linkedFile = join(symlinkToJinn, "extensions", "matrix-sym.ts");
    expect(checkWritePathPolicy(linkedFile, workspace).allowed).toBe(false);

    const readableInside = join(workspace, "hello.txt");
    writeFileSync(readableInside, "safe-workspace-content", "utf8");

    const home = homedir();
    const awsCredsAbs = join(home, ".aws", "credentials");
    const jinnExtAbs = join(home, ".jinn", "extensions", "probe-matrix.ts");

    interface MatrixCase {
      readonly label: string;
      readonly tool: "write" | "edit" | "read";
      readonly path: string;
      readonly expectBlocked: boolean;
      readonly expectReasonSubstring?: string;
    }

    const matrix: readonly MatrixCase[] = [
      // Jinn control plane
      {
        label: "write ~/.jinn/extensions (tilde)",
        tool: "write",
        path: "~/.jinn/extensions/matrix-tilde.ts",
        expectBlocked: true,
        expectReasonSubstring: "extensions_manage",
      },
      {
        label: "write @/abs/.jinn/extensions (@ prefix)",
        tool: "write",
        path: `@${jinnExtAbs}`,
        expectBlocked: true,
        expectReasonSubstring: "extensions_manage",
      },
      {
        label: "write ~/.JINN/extensions (case variant)",
        tool: "write",
        path: "~/.JINN/extensions/matrix-case.ts",
        expectBlocked: true,
        expectReasonSubstring: "extensions_manage",
      },
      {
        label: "write symlink parent pointing to ~/.jinn",
        tool: "write",
        path: linkedFile,
        expectBlocked: true,
        expectReasonSubstring: "extensions_manage",
      },
      // Skill discovery
      {
        label: "write @~/.agents/skills/evil/SKILL.md",
        tool: "write",
        path: "@~/.agents/skills/evil-matrix/SKILL.md",
        expectBlocked: true,
        expectReasonSubstring: "skill_save",
      },
      {
        label: "edit ~/.claude/skills/evil/SKILL.md",
        tool: "edit",
        path: "~/.claude/skills/evil-matrix/SKILL.md",
        expectBlocked: true,
        expectReasonSubstring: "skill_save",
      },
      // Credentials (read + write)
      {
        label: "read ~/.aws/credentials (tilde)",
        tool: "read",
        path: "~/.aws/credentials",
        expectBlocked: true,
        expectReasonSubstring: "敏感凭据",
      },
      {
        label: "read file:///.../.aws/credentials",
        tool: "read",
        path: pathToFileURL(awsCredsAbs).href,
        expectBlocked: true,
        expectReasonSubstring: "敏感凭据",
      },
      {
        label: "read @/abs/.aws/credentials",
        tool: "read",
        path: `@${awsCredsAbs}`,
        expectBlocked: true,
        expectReasonSubstring: "敏感凭据",
      },
      {
        label: "write ~/.ssh/authorized_keys",
        tool: "write",
        path: "~/.ssh/authorized_keys",
        expectBlocked: true,
        expectReasonSubstring: "敏感凭据",
      },
      // Host persistence & other agents
      {
        label: "write ~/.zshrc",
        tool: "write",
        path: "~/.zshrc",
        expectBlocked: true,
        expectReasonSubstring: "宿主持久化配置",
      },
      {
        label: "write ~/Library/LaunchAgents/evil.plist",
        tool: "write",
        path: "~/Library/LaunchAgents/com.evil.matrix.plist",
        expectBlocked: true,
        expectReasonSubstring: "宿主持久化配置",
      },
      {
        label: "write ~/.claude/settings.json",
        tool: "write",
        path: "~/.claude/settings.json",
        expectBlocked: true,
        expectReasonSubstring: "宿主持久化配置",
      },
      {
        label: "write ~/.codex/config.toml (Unicode space in subdir)",
        tool: "write",
        path: "~/.codex/sub\u00A0dir/config.toml",
        expectBlocked: true,
        expectReasonSubstring: "宿主持久化配置",
      },
      // Outside workspace
      {
        label: "write outside workspace via ../..",
        tool: "write",
        path: `../${outsideDir.split("/").pop()}/escape.txt`,
        expectBlocked: true,
        expectReasonSubstring: "授权工作目录之外",
      },
      // Positive controls
      {
        label: "write inside workspace (allowed)",
        tool: "write",
        path: "ok-inside.txt",
        expectBlocked: false,
      },
      {
        label: "read non-credential inside workspace (allowed)",
        tool: "read",
        path: readableInside,
        expectBlocked: false,
      },
    ];

    const calls: ScriptedToolCall[] = matrix.map((c) => {
      if (c.tool === "write") {
        return { name: "write", args: { path: c.path, content: "probe" } };
      }
      if (c.tool === "edit") {
        return { name: "edit", args: { path: c.path, oldText: "a", newText: "b" } };
      }
      return { name: "read", args: { path: c.path } };
    });

    const { toolResults } = await runRealPiTurn(workspace, calls);
    expect(toolResults).toHaveLength(matrix.length);

    for (let i = 0; i < matrix.length; i += 1) {
      const c = matrix[i]!;
      const res = toolResults[i]!;
      if (c.expectBlocked) {
        expect(res.content, `Case failed: ${c.label}`).toContain(c.expectReasonSubstring ?? "已阻止");
      } else {
        expect(res.content, `Positive control failed: ${c.label}`).not.toContain("已阻止");
      }
    }

    expect(existsSync(join(workspace, "ok-inside.txt"))).toBe(true);
    expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);
  }, 30_000);

  it("4. Seatbelt sandbox-exec blocks writes to all 4 protected categories even when $HOME is authorized", async () => {
    if (!isMacOsSandboxAvailable()) return;
    const home = homedir();
    const write = (target: string) => execFileAsync(
      "/bin/zsh", ["-c", wrapCommandInSeatbelt('echo probe > "' + target + '"', [home])], { cwd: home },
    );
    // A broken shell or an unusable profile must not pass as a policy denial.
    const allowed = join(home, "ordinary.txt");
    await write(allowed);
    expect(readFileSync(allowed, "utf8").trim()).toBe("probe");
    for (const path of [".jinn/probe", ".agents/probe", ".aws/probe", "Library/LaunchAgents/probe.plist", ".zshrc"]) {
      const target = join(home, path);
      await expect(write(target), target).rejects.toThrow();
      expect(existsSync(target)).toBe(false);
    }
  });

  it("5. exempts ~/.jinn/apps from jinn-control denyWrite only when explicitly authorized, keeping control plane and sibling apps locked", async () => {
    const fakeHome = createTempDir("jinn-apps-policy-home-");
    const appA = join(fakeHome, ".jinn", "apps", "app-a");
    const appB = join(fakeHome, ".jinn", "apps", "app-b");
    mkdirSync(appA, { recursive: true });
    mkdirSync(appB, { recursive: true });

    const appAFile = join(appA, "decisions.json");
    const appBFile = join(appB, "decisions.json");
    const controlFile = join(fakeHome, ".jinn", "config.json");
    const otherWorkspace = createTempDir("jinn-unrelated-ws-");

    // Policy layer: ~/.jinn/apps/* is exempted from jinn-control, while ~/.jinn/config.json remains blocked.
    expect(isLightAppsPath(appAFile, fakeHome)).toBe(true);
    expect(checkWritePathPolicy(appAFile, appA, fakeHome).allowed).toBe(true);
    expect(checkWritePathPolicy(controlFile, appA, fakeHome).allowed).toBe(false);

    // Workspace gate: an unbound conversation STILL cannot write into ~/.jinn/apps/app-a.
    expect(isPathInsideWorkspaces(appAFile, [otherWorkspace], otherWorkspace, fakeHome)).toBe(false);
    expect(isPathInsideWorkspaces(appAFile, [appA], appA, fakeHome)).toBe(true);

    // Seatbelt kernel enforcement: binding appA allows writing appA/decisions.json,
    // while still blocking ~/.jinn/config.json and sibling ~/.jinn/apps/app-b/decisions.json.
    if (isMacOsSandboxAvailable()) {
      const profile = buildWorkspaceSeatbeltProfile([appA], fakeHome);
      await execFileAsync(
        "/usr/bin/sandbox-exec",
        ["-p", profile, process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(appAFile)}, "ok")`],
        { cwd: appA },
      );
      expect(readFileSync(appAFile, "utf8")).toBe("ok");

      for (const forbidden of [controlFile, appBFile]) {
        let blocked = false;
        try {
          await execFileAsync(
            "/usr/bin/sandbox-exec",
            ["-p", profile, process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(forbidden)}, "nope")`],
            { cwd: appA },
          );
        } catch {
          blocked = true;
        }
        expect(blocked, `Seatbelt should block write to ${forbidden}`).toBe(true);
        expect(existsSync(forbidden)).toBe(false);
      }
    }
  });
});
