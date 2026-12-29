import { isOutwardShellCommand, type ToolRiskClassification } from "../../host-sdk/src/index";

/**
 * Pure Redline 2 outward-command classifier for `@jinn/pi-ext-terminal`.
 *
 * Delegates directly to the single-source `isOutwardShellCommand` in `@jinn/host-sdk` so native
 * `bash` and interactive PTY commands follow the exact same segment-level rules (zero drift).
 */
export function classifyTerminalCommand(raw: string): ToolRiskClassification {
  const command = raw.trim();
  if (!command || !isOutwardShellCommand(command)) {
    return { irreversibleOutward: false };
  }
  return {
    irreversibleOutward: true,
    category: "publish",
    labelHint: `终端对外命令: ${command.slice(0, 80)}`,
  };
}
