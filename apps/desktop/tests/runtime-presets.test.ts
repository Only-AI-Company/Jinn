import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACP_RUNTIME_PRESETS, CLI_RUNTIME_PRESETS } from "../src/shared/runtimePresets";
import { discoverLocalAgents, extractCliOutcome, findExecutable } from "../src/main/partners/partnerCliRunner";
import { formatAcpProbeFailure } from "../src/main/partners/acpClient";
import { PartnerRuntimeRegistry, resolveAcpCommandAndSignIns, resolveCliCommandAndSignIns } from "../src/main/partners/runtimeRegistry";
import type { PartnerConfig } from "../src/shared/domain";

/**
 * 伙伴外部驱动单一事实来源（SSOT）：
 * - ACP_RUNTIME_PRESETS：声明讲 ACP 协议的外部代理（agy / claude-code-acp / codex-acp / gemini）
 * - CLI_RUNTIME_PRESETS：声明不讲 ACP 或原生无头 CLI 代理（claude / codex）
 * - PartnerRuntimeRegistry 收口为 pi-session / acp / cli 三大通用驱动，不硬编码厂商适配器。
 */

describe("runtime presets & local discovery", () => {
  it("honors explicitly empty sign-in grants and does not infer credentials from an absolute custom command", () => {
    const base: PartnerConfig = {
      id: "custom-agent", name: "自定义代理", role: "worker", runtime: "acp", description: "测试",
      model: null, promptFile: "partners/custom-agent.md", allowedTools: null, defaultSkills: [], defaultCwd: null,
      enabled: true,
    };
    expect(resolveAcpCommandAndSignIns({ ...base, acpCommand: "agy", acpSignInPaths: [] }).signInPaths).toEqual([]);
    expect(resolveAcpCommandAndSignIns({ ...base, acpCommand: "/custom/bin/agy" }).signInPaths).toEqual([]);
    expect(resolveAcpCommandAndSignIns({ ...base, acpCommand: "agy" }).signInPaths).toEqual([".gemini/antigravity-cli", ".antigravity/settings.json"]);
    expect(resolveCliCommandAndSignIns({ ...base, runtime: "cli", cliPresetId: "claude-cli", acpCommand: "/custom/bin/claude" }).signInPaths).toEqual([]);
    expect(resolveCliCommandAndSignIns({ ...base, runtime: "cli", cliPresetId: "claude-cli", acpCommand: "claude", acpSignInPaths: [] }).signInPaths).toEqual([]);
  });
  it("every ready-made ACP agent says how it is started and which sign-in file is its own", () => {
    expect(ACP_RUNTIME_PRESETS.find((preset) => preset.id === "claude-code-acp")).toMatchObject({
      command: "claude-agent-acp",
      args: [],
      signInPaths: [".claude/.credentials.json"],
    });
    expect(ACP_RUNTIME_PRESETS.find((preset) => preset.id === "codex-acp")).toMatchObject({
      command: "codex-acp",
      args: [],
      signInPaths: [".codex/auth.json"],
    });
    expect(ACP_RUNTIME_PRESETS.find((preset) => preset.id === "gemini-acp")).toMatchObject({
      command: "gemini",
      args: ["--acp"],
      legacyArgs: [["--experimental-acp"]],
      signInPaths: [".gemini/oauth_creds.json"],
    });
    expect(ACP_RUNTIME_PRESETS.find((preset) => preset.id === "agy-acp")).toMatchObject({
      command: "agy",
      args: ["acp"],
      signInPaths: [".gemini/antigravity-cli", ".antigravity/settings.json"],
    });
    for (const preset of ACP_RUNTIME_PRESETS) {
      expect(preset.command).not.toContain(" ");
      for (const path of preset.signInPaths) expect(path.startsWith("/") || path.includes("..")).toBe(false);
    }
  });

  it("every CLI preset declares command, readOnly/write args and bounded sign-in paths", () => {
    expect(CLI_RUNTIME_PRESETS.some((p) => p.id === "zcode-cli")).toBe(false);
    expect(CLI_RUNTIME_PRESETS.find((p) => p.id === "claude-cli")).toMatchObject({
      command: "claude",
      readOnlyArgs: ["--permission-mode", "plan"],
      writeArgs: ["--permission-mode", "bypassPermissions"],
    });
    expect(CLI_RUNTIME_PRESETS.find((p) => p.id === "codex-cli")).toMatchObject({
      command: "codex",
      readOnlyArgs: ["--sandbox", "read-only"],
      writeArgs: ["--full-auto"],
    });
    for (const preset of CLI_RUNTIME_PRESETS) {
      expect(preset.command).not.toContain(" ");
      for (const p of preset.signInPaths) expect(p.startsWith("/") || p.includes("..")).toBe(false);
    }
  });

  it("the registry serves pi-session, acp, and generic cli adapters", () => {
    const registry = new PartnerRuntimeRegistry();
    expect(registry.get("pi-session")).toBeDefined();
    expect(registry.get("acp")?.supportsCustomCommand).toBe(true);
    expect(registry.get("acp")?.probeSessionConfig).toBeTypeOf("function");
    expect(registry.get("cli")?.supportsCustomCommand).toBe(true);
  });

  it("discoverLocalAgents scans binaries and sign-in paths without launching agents, ranking ready agents first", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "jinn-discover-"));
    const prevPath = process.env.PATH;
    try {
      const localBin = join(fakeHome, ".local", "bin");
      mkdirSync(localBin, { recursive: true });
      const fakeClaude = join(localBin, "claude");
      writeFileSync(fakeClaude, "#!/bin/sh\necho ok\n");
      chmodSync(fakeClaude, 0o755);
      mkdirSync(join(fakeHome, ".claude"), { recursive: true });
      writeFileSync(join(fakeHome, ".claude", ".credentials.json"), "{}");

      process.env.PATH = "";
      const discovered = discoverLocalAgents(fakeHome);
      const claude = discovered.find((a) => a.presetId === "claude-cli");
      expect(claude).toMatchObject({
        runtime: "cli",
        command: "claude",
        installed: true,
        resolvedPath: fakeClaude,
        signInDetected: true,
      });
      expect(discovered[0]?.installed).toBe(true);
      expect(discovered[0]?.signInDetected).toBe(true);
    } finally {
      process.env.PATH = prevPath;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("extractCliOutcome parses single JSON, JSONL streams, and plain text cleanly", () => {
    expect(
      extractCliOutcome(JSON.stringify({ result: "Claude done", session_id: "sess_123" }), ""),
    ).toEqual({ text: "Claude done", sessionId: "sess_123" });

    const jsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "thr_codex_1" }),
      JSON.stringify({ type: "item.completed", item: { text: "Codex final answer" } }),
    ].join("\n");
    expect(extractCliOutcome(jsonl, "")).toEqual({
      text: "Codex final answer",
      sessionId: "thr_codex_1",
    });

    expect(extractCliOutcome("plain stdout line", "")).toEqual({
      text: "plain stdout line",
      sessionId: null,
    });
    expect(extractCliOutcome("", "stderr fallback")).toEqual({
      text: "stderr fallback",
      sessionId: null,
    });
  });

  it("findExecutable resolves binaries under nvm node bin directories when PATH lacks them", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "jinn-nvm-bin-"));
    const prevPath = process.env.PATH;
    const prevNvmBin = process.env.NVM_BIN;
    try {
      const nvmBin = join(fakeHome, ".nvm", "versions", "node", "v24.21.0", "bin");
      mkdirSync(nvmBin, { recursive: true });
      const binPath = join(nvmBin, "codex-acp");
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binPath, 0o755);

      process.env.PATH = "";
      delete process.env.NVM_BIN;
      expect(findExecutable("codex-acp", [], fakeHome)).toBe(binPath);
    } finally {
      process.env.PATH = prevPath;
      if (prevNvmBin !== undefined) process.env.NVM_BIN = prevNvmBin;
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("formatAcpProbeFailure classifies missing native binary, auth, and protocol closure cleanly", () => {
    const nativeErr = Object.assign(new Error("Internal error"), {
      code: -32603,
      data: {
        details:
          "Claude native binary not found for darwin-arm64. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set CLAUDE_CODE_EXECUTABLE.",
      },
    });
    const formattedNative = formatAcpProbeFailure("claude-agent-acp", nativeErr);
    expect(formattedNative).toContain("[missing_binary]");
    expect(formattedNative).toContain("CLAUDE_CODE_EXECUTABLE");

    const authErr = Object.assign(new Error("Request failed"), {
      data: { message: "Authentication required" },
    });
    expect(formatAcpProbeFailure("agy", authErr)).toContain("[auth_required]");

    const closedMsg = formatAcpProbeFailure("codex-acp", new Error("ACP connection closed"), "", "（退出码：1）");
    expect(closedMsg).toContain("[protocol_closed]");
    expect(closedMsg).toContain("退出码：1");
  });
});
