import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NOT_DONE_LEAD } from "../src/main/safety/notDone";
import { UNATTENDED_NOTE } from "../src/main/safety/approvalNotes";
import { loadChatHistoryFromSessionFile } from "../src/main/pi/sessionHistory";
import { toolEndSummary } from "../src/main/pi/turnEvents";

/**
 * A conversation opened again is worded as it was while it ran. A step the host held back before it
 * ran — refused, stopped by a rule, or parked for the person — was never a tool that failed, and
 * must not turn into one on the way back from the file.
 */

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** One turn — a request, a reply that calls the tools, their results, a closing reply — read back as the conversation shows it. */
function reloadedSteps(
  ...results: readonly { readonly name: string; readonly isError: boolean; readonly text: string }[]
): readonly { readonly status: string; readonly held?: string; readonly summary: string }[] {
  const dir = mkdtempSync(join(tmpdir(), "jinn-history-held-"));
  dirs.push(dir);
  const file = join(dir, "session.jsonl");
  const ts = new Date().toISOString();
  const entries = [
    { type: "session", version: 3, id: "sess-held", timestamp: ts, cwd: dir },
    { type: "message", id: "u1", parentId: null, timestamp: ts, message: { role: "user", content: [{ type: "text", text: "跑一下" }] } },
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: ts,
      message: { role: "assistant", content: results.map((result, index) => ({ type: "toolCall", id: `tc-${index + 1}`, name: result.name, arguments: {} })) },
    },
    ...results.map((result, index) => ({
      type: "message",
      id: `r${index + 1}`,
      parentId: index === 0 ? "a1" : `r${index}`,
      timestamp: ts,
      message: { role: "toolResult", toolCallId: `tc-${index + 1}`, isError: result.isError, content: [{ type: "text", text: result.text }] },
    })),
    {
      type: "message",
      id: "a2",
      parentId: `r${results.length}`,
      timestamp: ts,
      message: { role: "assistant", content: [{ type: "text", text: "做完了。" }] },
    },
  ];
  writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return loadChatHistoryFromSessionFile(file, "老板")[1]?.steps ?? [];
}

describe("A held-back step, read back from the conversation file", () => {
  it("is marked and worded as it was while the turn ran — never as a tool that failed", () => {
    const parked = `${NOT_DONE_LEAD}${UNATTENDED_NOTE}`;
    const refused = `${NOT_DONE_LEAD}被打回了，修改意见是「先别推」。没有任何外部改动。`;
    const steps = reloadedSteps(
      { name: "bash", isError: true, text: parked },
      { name: "write", isError: true, text: refused },
      { name: "bash", isError: true, text: "fatal: not a git repository" },
      { name: "read", isError: false, text: "ok" },
    );

    expect(steps.map((step) => [step.status, step.held ?? null])).toEqual([
      ["held", "parked"],
      ["held", "not-run"],
      ["error", null],
      ["done", null],
    ]);
    // The digest a live turn gave, made by the same rule rather than a second wording of it.
    expect(steps.map((step) => step.summary)).toEqual([
      toolEndSummary("bash", false, { content: [{ type: "text", text: parked }] }),
      toolEndSummary("write", false, { content: [{ type: "text", text: refused }] }),
      toolEndSummary("bash", false, { content: [{ type: "text", text: "fatal: not a git repository" }] }),
      "read 已完成",
    ]);
    expect(steps[0]?.summary).toBe("bash 等你决定：这一步没有执行；要做的话，在这里回复一句");
    expect(steps[1]?.summary).toBe("write 未执行：被打回了，修改意见是「先别推」。没有任何外部改动。");
    expect(steps[2]?.summary).toBe("bash 失败：fatal: not a git repository");
  });

  it("records the turn's completion timestamp from the final step rather than the initial step", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-history-ts-"));
    dirs.push(dir);
    const file = join(dir, "session.jsonl");
    const entries = [
      { type: "session", version: 3, id: "sess-ts", timestamp: "2026-12-28T04:01:00.000Z", cwd: dir },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-28T04:01:05.000Z", message: { role: "user", content: [{ type: "text", text: "开始执行长任务" }] } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-28T04:01:13.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} }] } },
      { type: "message", id: "r1", parentId: "a1", timestamp: "2026-12-28T04:30:54.000Z", message: { role: "toolResult", toolCallId: "tc-1", isError: false, content: [{ type: "text", text: "done" }] } },
      { type: "message", id: "a2", parentId: "r1", timestamp: "2026-12-28T04:31:35.154Z", message: { role: "assistant", content: [{ type: "text", text: "全部执行完毕。" }] } },
    ];
    writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
    const history = loadChatHistoryFromSessionFile(file, "老板");
    expect(history).toHaveLength(2);
    expect(history[0]?.createdAt).toBe("2026-12-28T04:01:05.000Z");
    expect(history[1]?.createdAt).toBe("2026-12-28T04:31:35.154Z");
  });

  it("falls back to numeric message timestamps when entry.timestamp is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-history-ts-fallback-"));
    dirs.push(dir);
    const file = join(dir, "session.jsonl");
    const uMs = Date.parse("2026-12-28T04:01:05.000Z");
    const aMs = Date.parse("2026-12-28T04:31:35.000Z");
    const entries = [
      { type: "session", version: 3, id: "sess-ts-fallback", timestamp: "2026-12-28T04:01:00.000Z", cwd: dir },
      { type: "message", id: "u1", parentId: null, timestamp: "", message: { role: "user", timestamp: uMs, content: [{ type: "text", text: "你好" }] } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "", message: { role: "assistant", timestamp: aMs, content: [{ type: "text", text: "收到。" }] } },
    ];
    writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
    const history = loadChatHistoryFromSessionFile(file, "老板");
    expect(history[0]?.createdAt).toBe("2026-12-28T04:01:05.000Z");
    expect(history[1]?.createdAt).toBe("2026-12-28T04:31:35.000Z");
  });
});
