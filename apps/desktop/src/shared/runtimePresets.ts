/**
 * Single source of truth for external partner agents (ACP & headless CLI).
 * A new external agent is declared here as pure data — command, args, read-only/write flags,
 * optional macOS .app probe paths, and its own sign-in files — never hardcoded inside runtime logic.
 */

/** An agent that speaks the Agent Client Protocol, as its maker says to start it. */
export interface AcpRuntimePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  /** Historical command names accepted when loading older Partner configurations. */
  readonly aliases?: readonly string[];
  /** Old launch arguments migrated at use time when an agent changes its official flag. */
  readonly legacyArgs?: readonly (readonly string[])[];
  /** Optional extra absolute/tilde paths (e.g. inside /Applications/*.app) to probe during discovery. */
  readonly probePaths?: readonly string[];
  readonly args: readonly string[];
  /** Sign-in files or directories under the home directory that are this agent's own and it may read. */
  readonly signInPaths: readonly string[];
  /** Optional official docs / installation guide URL shown only when the command is missing. */
  readonly installUrl?: string;
  /** Optional copyable shell install command shown only when the command is missing. */
  readonly installCommand?: string;
  /** Optional copyable login command shown only when sign-in files are not detected. */
  readonly loginCommand?: string;
}

/** A headless CLI agent invoked per-task under the Seatbelt sandbox. */
export interface CliRuntimePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  /** Optional extra absolute/tilde paths (e.g. inside /Applications/*.app) to probe during discovery. */
  readonly probePaths?: readonly string[];
  /** Base arguments always passed to the CLI (e.g. JSON output / no-color). */
  readonly args: readonly string[];
  /** Arguments immediately preceding the prompt text (empty array appends prompt as final positional arg). */
  readonly promptArgs: readonly string[];
  /** Optional flag used to pass cwd explicitly (e.g. "--cwd"). */
  readonly cwdFlag?: string;
  /** Extra args when readOnlyWorkspace is true. */
  readonly readOnlyArgs: readonly string[];
  /** Extra flags for isolated room turns in arbitrary approved folders, including scratch. */
  readonly roomReadOnlyArgs?: readonly string[];
  /** Extra args when readOnlyWorkspace is false (write-enabled). */
  readonly writeArgs: readonly string[];
  /** Optional flag to resume a prior external session (e.g. "--resume"). */
  readonly resumeFlag?: string;
  /** Optional flag to pass an explicit model id (e.g. "--model" or "-m"). */
  readonly modelFlag?: string;
  /** Sign-in files or directories under the home directory that are this agent's own and it may read. */
  readonly signInPaths: readonly string[];
  readonly installUrl?: string;
  readonly installCommand?: string;
  readonly loginCommand?: string;
}

/** One external agent discovered (or probed) on the current machine. */
export interface DiscoveredLocalAgent {
  readonly presetId: string;
  readonly name: string;
  readonly description: string;
  readonly runtime: "acp" | "cli";
  readonly command: string;
  readonly args: readonly string[];
  readonly signInPaths: readonly string[];
  readonly installed: boolean;
  readonly resolvedPath: string | null;
  readonly signInDetected: boolean;
  readonly installUrl?: string;
  readonly installCommand?: string;
  readonly loginCommand?: string;
}

export const ACP_RUNTIME_PRESETS: readonly AcpRuntimePreset[] = [
  {
    id: "agy-acp",
    name: "Antigravity（ACP）",
    description: "官方 agy acp 协议代理，支持实时模型与模式探测",
    command: "agy",
    args: ["acp"],
    signInPaths: [".gemini/antigravity-cli", ".antigravity/settings.json"],
    installUrl: "https://antigravity.google/",
    loginCommand: "agy login",
  },
  {
    id: "claude-code-acp",
    name: "Claude Code（ACP）",
    description: "Claude Code 官方 ACP 桥接代理",
    command: "claude-agent-acp",
    aliases: ["claude-code-acp"],
    args: [],
    signInPaths: [".claude/.credentials.json"],
    installUrl: "https://github.com/agentclientprotocol/claude-agent-acp",
    installCommand: "npm install -g --include=optional @agentclientprotocol/claude-agent-acp",
    loginCommand: "claude",
  },
  {
    id: "codex-acp",
    name: "Codex（ACP）",
    description: "OpenAI Codex ACP 桥接代理",
    command: "codex-acp",
    args: [],
    signInPaths: [".codex/auth.json"],
    installUrl: "https://github.com/agentclientprotocol/codex-acp",
    installCommand: "npm install -g --include=optional @agentclientprotocol/codex-acp",
    loginCommand: "codex login",
  },
  {
    id: "gemini-acp",
    name: "Gemini（ACP）",
    description: "Gemini CLI ACP 协议代理",
    command: "gemini",
    args: ["--acp"],
    legacyArgs: [["--experimental-acp"]],
    signInPaths: [".gemini/oauth_creds.json"],
    installUrl: "https://github.com/google-gemini/gemini-cli",
    installCommand: "npm install -g @google/gemini-cli",
    loginCommand: "gemini",
  },
];

export function findAcpPresetByCommand(command: string | null | undefined): AcpRuntimePreset | undefined {
  if (!command) return undefined;
  const base = command.trim().split(/[\\/]/u).pop()?.toLowerCase() ?? "";
  return ACP_RUNTIME_PRESETS.find(
    (preset) => preset.command.toLowerCase() === base || preset.aliases?.some((alias) => alias.toLowerCase() === base),
  );
}

export const CLI_RUNTIME_PRESETS: readonly CliRuntimePreset[] = [
  {
    id: "claude-cli",
    name: "Claude Code（CLI）",
    description: "本机 Claude Code 无头 CLI（claude -p --output-format json）",
    command: "claude",
    args: ["--output-format", "json"],
    promptArgs: ["-p"],
    readOnlyArgs: ["--permission-mode", "plan"],
    writeArgs: ["--permission-mode", "bypassPermissions"],
    resumeFlag: "--resume",
    modelFlag: "--model",
    signInPaths: [".claude/.credentials.json"],
    installUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude",
  },
  {
    id: "codex-cli",
    name: "Codex（CLI）",
    description: "本机 OpenAI Codex 无头 CLI（codex exec --json）",
    command: "codex",
    args: ["exec", "--json"],
    promptArgs: [],
    readOnlyArgs: ["--sandbox", "read-only"],
    roomReadOnlyArgs: ["--skip-git-repo-check"],
    writeArgs: ["--full-auto"],
    modelFlag: "-m",
    signInPaths: [".codex/auth.json"],
    installUrl: "https://github.com/openai/codex",
    installCommand: "npm install -g @openai/codex",
    loginCommand: "codex login",
  },
];

export function findCliPresetById(id: string | null | undefined): CliRuntimePreset | undefined {
  if (!id) return undefined;
  return CLI_RUNTIME_PRESETS.find((preset) => preset.id === id);
}

export function findCliPresetByCommand(command: string | null | undefined): CliRuntimePreset | undefined {
  if (!command) return undefined;
  const trimmed = command.trim();
  const base = trimmed.split("/").pop()?.toLowerCase() ?? "";
  return CLI_RUNTIME_PRESETS.find((preset) => preset.command.toLowerCase() === base);
}
