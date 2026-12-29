import { describe, expect, it } from "vitest";
import { explainSandboxDenial } from "../src/main/safety/sandboxDenial";

/**
 * Since 2026-12-18 the agent's command runs under `/bin/bash`, and bash reports a refusal naming
 * itself first: `/bin/bash: /outside/file: Operation not permitted`. The explanation took the first
 * path on the line for what was refused and told the model that `/bin/bash` lay outside the
 * authorized directories — which can only read as "the shell is not allowed".
 */
describe("a sandbox refusal reported by a shell that names itself by its path", () => {
  const context = { cwd: "/Users/someone/proj", workspaces: ["/Users/someone/proj"] };

  it("is explained by what was refused, not by the shell that reported it", () => {
    const hint = explainSandboxDenial("/bin/bash: /Users/Shared/outside.txt: Operation not permitted", context);
    expect(hint).toContain("outside.txt");
    expect(hint).not.toContain("/bin/bash");
    expect(hint).toContain("授权工作目录之外");
    expect(hint).toContain("/Users/someone/proj");
  });

  it("still names a system tool the kernel refused to run, with or without a line number", () => {
    for (const line of [
      "/bin/bash: /usr/bin/security: Operation not permitted",
      "/bin/bash: line 2: /usr/bin/security: Operation not permitted",
    ]) {
      const hint = explainSandboxDenial(line, context);
      expect(hint, line).toContain("钥匙串工具");
      expect(hint, line).not.toContain("/bin/bash");
    }
  });

  it("reads every other wording as before", () => {
    expect(explainSandboxDenial("cat: /Users/someone/.ssh/id_rsa: Operation not permitted", context)).toContain(".ssh/id_rsa");
    expect(explainSandboxDenial("zsh: operation not permitted: security", context)).toContain("钥匙串工具");
    expect(explainSandboxDenial("EPERM: operation not permitted, open '/Users/someone/Desktop/out.pdf'", context)).toContain("授权工作目录之外");
  });
});
