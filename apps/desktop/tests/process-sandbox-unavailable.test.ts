import { describe, expect, it, vi } from "vitest";

/** The wording a person reads where the sandbox is missing — read here, since the only supported platform has it. */
vi.mock("../src/main/safety/seatbeltSandbox", async (original) => ({
  ...(await original<typeof import("../src/main/safety/seatbeltSandbox")>()),
  isMacOsSandboxAvailable: () => false,
}));

describe("without the sandbox", () => {
  it("nothing is started, and the reason says what happened, what to do and what is safe", async () => {
    const { requireSandboxedStart, sandboxedStart } = await import("../src/main/safety/processSandbox");
    const start = sandboxedStart("/usr/local/bin/worker", ["--flag"], ["/Users/someone/project"]);
    expect(start.kind).toBe("refused");
    if (start.kind !== "refused") return;
    expect(start.reason).toMatch(/没有启动.*没有读写任何文件。.*请确认.*sandbox-exec 存在后再试。.*原样未动。/s);
    expect(() => requireSandboxedStart("/usr/local/bin/worker", [], [])).toThrow(/没有启动/);
  });
});
