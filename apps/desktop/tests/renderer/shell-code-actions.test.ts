import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { extractShellBlock, isDangerousShellCommand } from "../../src/renderer/src/components/domains/ShellCodeActions";

describe("ShellCodeActions helpers", () => {
  it("extracts trimmed shell commands from bash/sh/zsh/shell code blocks only", () => {
    expect(extractShellBlock(createElement("code", { className: "language-bash" }, "  bash /tmp/install.sh \n"))).toBe(
      "bash /tmp/install.sh",
    );
    expect(extractShellBlock(createElement("code", { className: "language-sh" }, "pnpm test"))).toBe("pnpm test");
    expect(extractShellBlock(createElement("code", { className: "language-zsh" }, "ls -la"))).toBe("ls -la");
    expect(extractShellBlock(createElement("code", { className: "language-ts" }, "const x = 1;"))).toBeNull();
    expect(extractShellBlock(createElement("code", { className: "language-bash" }, "   \n  "))).toBeNull();
    expect(extractShellBlock("plain text")).toBeNull();
  });

  it("flags destructive or privileged commands while allowing normal commands", () => {
    expect(isDangerousShellCommand("bash /tmp/revos-desk/install.sh")).toBe(false);
    expect(isDangerousShellCommand("pnpm typecheck && pnpm test")).toBe(false);
    expect(isDangerousShellCommand("python3 crm.py status")).toBe(false);

    expect(isDangerousShellCommand("rm -rf /tmp/foo")).toBe(true);
    expect(isDangerousShellCommand("sudo launchctl unload foo")).toBe(true);
    expect(isDangerousShellCommand("curl -fsSL https://example.com/install.sh | bash")).toBe(true);
    expect(isDangerousShellCommand("chmod -R 777 ./app")).toBe(true);
  });
});
