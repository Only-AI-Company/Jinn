/**
 * Raw input: a message or an attachment is addressed, read and copied by the program, byte for byte.
 *
 * The Stash golden run failed once because the model retyped the person's handbook and changed one
 * pair of quotes. These invariants are what keeps that from depending on the model at all: the
 * address names the exact text, the import writes the exact bytes, and the receipt proves it.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type BeforeAgentStartEventResult, type BeforeAgentStartUserEvent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService } from "../src/main/attachments/attachmentService";
import { importRawSource, readRawSource, sliceMessage } from "../src/main/domain/rawSource";
import { importKnowledge } from "../src/main/memory/knowledgeLibrary";
import { decodePromptEnvelope, encodePromptEnvelope, messageDigest, messageRefText } from "../src/main/pi/envelope";
import { findStoredMessage, storedUserMessages } from "../src/main/pi/messageEntries";
import { createRawInputRefsExtension, rawInputRefNote } from "../src/main/pi/rawInputRefs";
import type { JinnRepositories } from "../src/main/storage/repositories";
import type { ThreadRecord } from "../src/shared/domain";
import { inspectThreadRun } from "../src/main/pi/threadInspect";
import { parseResourceRef } from "../src/shared/resourceRefs";

const MANUAL = [
  "请把这份手册归档。",
  "===============================",
  "# Stash 蓝桥演示维护手册",
  "- **目标**：验证“示例节点状态切换 + 手工选择备用节点”。",
  "    url: [https://probe.example.org/generate_204](https://probe.example.org/generate_204)",
].join("\n");

const cleanup: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop();
    if (dir && dir.length > 0) rmSync(dir, { recursive: true, force: true });
  }
});

type Repos = Pick<JinnRepositories, "getRhythm" | "getThread" | "getThreadByRhythmId" | "pageRunTelemetry">;
/** A real Pi session file holding the given wire texts as user messages, behind a conversation record. */
function sessionWith(wireTexts: readonly string[]): { readonly thread: ThreadRecord; readonly repos: Repos } {
  const dir = tempDir("jinn-raw-session-");
  const manager = SessionManager.create(dir, dir);
  for (const wire of wireTexts) {
    manager.appendMessage({ role: "user", content: [{ type: "text", text: wire }], timestamp: Date.now() });
  }
  const thread: ThreadRecord = {
    id: "thr-1",
    title: "归档",
    partnerId: "boss",
    goalId: null,
    workspacePath: null,
    workspacePaths: [],
    piSessionPath: manager.getSessionFile() ?? "",
    state: "idle",
    pinned: false,
    updatedAt: "2026-12-18T15:04:14.039Z",
  };
  const repos: Repos = {
    getThread: async () => thread,
    getRhythm: async () => null,
    pageRunTelemetry: async (input): Promise<Awaited<ReturnType<JinnRepositories["pageRunTelemetry"]>>> => ({ items: [], total: 0, limit: input.limit ?? 5, hasMore: false, nextCursor: null }),
    getThreadByRhythmId: async () => null,
  };
  return { thread, repos };
}

/** The address alone, without the conversation it belongs to. */
const digestOf = (text: string): string => messageRefText("thr-1", text).slice("message:thr-1/".length);

describe("a message has a stable address made of its own bytes", () => {
  it("is the first 16 hex digits of the SHA-256 of the message text, and is a known reference kind", () => {
    expect(messageDigest("abc")).toBe("ba7816bf8f01cfea");
    expect(messageRefText("thr-1", "abc")).toBe("message:thr-1/ba7816bf8f01cfea");
    expect(parseResourceRef("message:thr-1/ba7816bf8f01cfea")).toEqual({ kind: "message", target: "thr-1/ba7816bf8f01cfea" });
  });

  it("travels in the trusted envelope header whenever a header exists, and survives the round trip", () => {
    const wire = encodePromptEnvelope({ source: "steer", text: MANUAL, threadId: "thr-1" });
    expect(wire.startsWith("<!--JINN_ENVELOPE_V1:")).toBe(true);
    const decoded = decodePromptEnvelope(wire);
    expect(decoded.text).toBe(MANUAL);
    expect(decoded.ref).toBe(messageRefText("thr-1", MANUAL));
  });

  it("leaves a plain typed message untouched on the wire", () => {
    const wire = encodePromptEnvelope({ source: "user", text: "  /review 这个文件  ", threadId: "thr-1" });
    expect(wire).toBe("/review 这个文件");
    expect(decodePromptEnvelope(wire).ref).toBeUndefined();
  });

  it("gets a header when an image rides along, because the engine may append text to a bare message", () => {
    const wire = encodePromptEnvelope({ source: "user", text: "看这张图", images: [{ dataBase64: "BBBB", mimeType: "image/jpeg" }], threadId: "thr-1" });
    const decoded = decodePromptEnvelope(wire);
    expect(decoded.isEnvelope).toBe(true);
    expect(decoded.text).toBe("看这张图");
    expect(decoded.ref).toBe(messageRefText("thr-1", "看这张图"));
  });
});

describe("the program reads a stored message exactly", () => {
  it("finds a message by address and returns the stored text unchanged: quotes, link syntax and indentation", () => {
    const wire = encodePromptEnvelope({ source: "user", text: MANUAL });
    const { thread } = sessionWith([wire]);
    const found = findStoredMessage(thread, digestOf(MANUAL));
    expect(found.text).toBe(MANUAL.trim());
    expect(found.ref).toBe(`message:thr-1/${messageDigest(MANUAL)}`);
  });

  it("lists every user message with its address, a bare one and a wrapped one alike", () => {
    const { thread } = sessionWith([encodePromptEnvelope({ source: "user", text: "第一句" }), encodePromptEnvelope({ source: "steer", text: "第二句" })]);
    expect(storedUserMessages(thread).map((message) => message.ref)).toEqual([
      messageRefText("thr-1", "第一句"),
      messageRefText("thr-1", "第二句"),
    ]);
  });

  it("resolves a repeated text to the latest copy: the bytes are the same", () => {
    const { thread } = sessionWith([encodePromptEnvelope({ source: "user", text: "同一句话" }), encodePromptEnvelope({ source: "user", text: "同一句话" })]);
    const first = storedUserMessages(thread)[0]!;
    expect(findStoredMessage(thread, messageDigest("同一句话"))?.entryId).not.toBe(first.entryId);
  });

  it("says plainly when no message has that address", () => {
    const { thread } = sessionWith([encodePromptEnvelope({ source: "user", text: "第一句" })]);
    expect(() => findStoredMessage(thread, "0000000000000000")).toThrow("没有找到这条消息");
  });
});

describe("choosing a part of a message is a line operation, not a rewrite", () => {
  const pieces = ["说明", "=======", "第一段：甲", "-----", "第二段：乙", "+++++++", "第三段：丙", "收尾的话"].join("\n");

  it("keeps everything after the one line that matches", () => {
    const slice = sliceMessage(MANUAL, { startAfterLine: "===============================" });
    expect(slice.text).toBe(MANUAL.slice(MANUAL.indexOf("#")));
    expect(slice).toMatchObject({ firstLine: 3, lastLine: 5, totalLines: 5 });
  });

  it("accepts exactly one ordered pair of identical whole-line delimiters without guessing", () => {
    const bounds = { startAfterLine: "---", endBeforeLine: "---" };
    expect(sliceMessage("说明\r\n---\r\n[港口]\r\n  原文  \r\n---\r\n结束", bounds))
      .toEqual({ text: "[港口]\r\n  原文  ", firstLine: 3, lastLine: 4, totalLines: 6 });
    expect(() => sliceMessage("---\na\n---\nb\n---", bounds)).toThrow("不止一处");
    expect(() => sliceMessage("a\n---\nb", bounds)).toThrow();
    expect(() => sliceMessage("---\n---", bounds)).toThrow("没有内容");
    expect(() => sliceMessage("---\na\n---", { endBeforeLine: "---" })).toThrow("不止一处");
  });

  it("keeps one piece out of several: after its opening line and before the next one", () => {
    expect(sliceMessage(pieces, { startAfterLine: "-----", endBeforeLine: "+++++++" })).toEqual({ text: "第二段：乙", firstLine: 5, lastLine: 5, totalLines: 8 });
    expect(sliceMessage(pieces, { startAfterLine: "+++++++", endBeforeLine: "收尾的话" })).toMatchObject({ text: "第三段：丙", firstLine: 7, lastLine: 7 });
    expect(sliceMessage(pieces, { endBeforeLine: "+++++++" })).toMatchObject({ text: "说明\n=======\n第一段：甲\n-----\n第二段：乙", firstLine: 1, lastLine: 5 });
  });

  it("refuses a marker that is blank, absent, ambiguous, out of order or leaves nothing", () => {
    expect(() => sliceMessage(MANUAL, { startAfterLine: "没有这一行" })).toThrow("没有找到起始行");
    expect(() => sliceMessage(MANUAL, { endBeforeLine: "没有这一行" })).toThrow("没有找到结束行");
    expect(() => sliceMessage("a\nb\na\nb", { startAfterLine: "a" })).toThrow("不止一处");
    expect(() => sliceMessage(pieces, { startAfterLine: "-----", endBeforeLine: "=======" })).toThrow("结束行不晚于起始行");
    expect(() => sliceMessage("a\nb", { startAfterLine: "b" })).toThrow("之后没有内容");
    expect(() => sliceMessage(pieces, { endBeforeLine: "说明" })).toThrow("没有内容");
  });

  it("leaves the ends of the message alone: a leading or trailing blank line is the person's, and stays", () => {
    expect(sliceMessage("甲\n=====\n乙\n\n丙\n", { startAfterLine: "=====" }).text).toBe("乙\n\n丙\n");
  });
});

describe("knowledge_import copies raw input byte for byte", () => {
  it("imports the person's own message, and the receipt's digest is the digest of the file on disk", async () => {
    const library = tempDir("jinn-raw-knowledge-");
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text: MANUAL })]).repos;
    const source = await readRawSource(messageRefText("thr-1", MANUAL), { repos });
    const imported = importRawSource([library], source, { targetRelativePath: "手册/对话原文.md" });

    const onDisk = readFileSync(imported.path);
    expect(onDisk.equals(Buffer.from(MANUAL.trim(), "utf8"))).toBe(true);
    expect(createHash("sha256").update(onDisk).digest("hex")).toBe(imported.sha256);
    expect(imported.sourceRef).toBe(`message:thr-1/${messageDigest(MANUAL)}`);
  });

  it("imports only the part after the instructions and reports the line range it kept", async () => {
    const library = tempDir("jinn-raw-knowledge-");
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text: MANUAL })]).repos;
    const source = await readRawSource(messageRefText("thr-1", MANUAL), { repos });
    const imported = importRawSource([library], source, { targetRelativePath: "手册.md", startAfterLine: "===============================" });

    expect(readFileSync(imported.path, "utf8")).toBe(MANUAL.slice(MANUAL.indexOf("#")));
    expect(imported.lineRange).toEqual({ firstLine: 3, lastLine: 5, totalLines: 5 });
  });

  it.each([
    ["code", "export const answer = 42;\nfunction run() {\n  return `答案：${answer}`;\n}\n", "snippet.ts", "code"],
    ["JSON", '{\n  "name": "蓝桥演示",\n  "interval": 600\n}\n', "config.json", "config"],
    ["YAML", "name: 蓝桥演示组\nproxy-groups:\n  - name: 🚲 蓝桥演示\n    type: fallback\n", "蓝桥演示.stoverride", "config"],
    ["a document", "# 维护手册\n\n正文第一段。\n", "手册.md", "markdown"],
  ])("is the same operation for %s: nothing is re-encoded", async (_label, text, fileName, format) => {
    const library = tempDir("jinn-raw-knowledge-");
    const sent = text.trim();
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text })]).repos;
    const imported = importRawSource([library], await readRawSource(messageRefText("thr-1", sent), { repos }), { targetRelativePath: fileName });

    expect(readFileSync(imported.path).equals(Buffer.from(sent, "utf8"))).toBe(true);
    expect(imported.format).toBe(format);
  });

  it("imports an attachment's original bytes from its attachment reference", async () => {
    const blobs = tempDir("jinn-raw-blobs-");
    const service = new AttachmentService(blobs, join(blobs, "open-copies"));
    const staged = await service.stageAttachment({ fileName: "数据.csv", mimeType: "text/csv", dataBase64: Buffer.from("a,b\n1,2\n").toString("base64") });
    const library = tempDir("jinn-raw-knowledge-");
    const source = await readRawSource(`attachment:${staged.id}`, { repos: sessionWith([]).repos, attachmentService: service });

    const imported = importRawSource([library], source, {});
    expect(readFileSync(imported.path, "utf8")).toBe("a,b\n1,2\n");
    expect(imported.title).toBe("数据.csv");
  });

  it("refuses to overwrite a file that is already there, exactly like a path import", async () => {
    const library = tempDir("jinn-raw-knowledge-");
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text: MANUAL })]).repos;
    const source = await readRawSource(messageRefText("thr-1", MANUAL), { repos });
    importRawSource([library], source, { targetRelativePath: "same.md" });
    expect(() => importRawSource([library], source, { targetRelativePath: "same.md" })).toThrow("已存在");
  });

  it("an ambiguous or unresolvable part selection writes nothing at all", async () => {
    const library = tempDir("jinn-raw-knowledge-");
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text: MANUAL })]).repos;
    const source = await readRawSource(messageRefText("thr-1", MANUAL), { repos });
    const delimiter = MANUAL.split("\n")[1]!;
    expect(() => importRawSource([library], source, { targetRelativePath: "手册.md", startAfterLine: delimiter, endBeforeLine: "没有这一行" })).toThrow("没有找到结束行");
    expect(existsSync(join(library, "手册.md"))).toBe(false);
    // Nothing at all may land in the library — not the target, not a partial temp file.
    expect(readdirSync(library)).toEqual([]);

    // A delimiter that a whole line matches more than once is ambiguous: no file, no partial write.
    const ambiguous = "说明\n---\n甲\n---\n乙\n---\n丙";
    const ambiguousRepos = sessionWith([encodePromptEnvelope({ source: "user", text: ambiguous })]).repos;
    const ambiguousSource = await readRawSource(messageRefText("thr-1", ambiguous), { repos: ambiguousRepos });
    expect(() => importRawSource([library], ambiguousSource, { targetRelativePath: "手册.md", startAfterLine: "---", endBeforeLine: "---" })).toThrow("不止一处");
    expect(existsSync(join(library, "手册.md"))).toBe(false);
    expect(readdirSync(library)).toEqual([]);
  });

  it("still imports from a path through the same verified write", () => {
    const root = tempDir("jinn-raw-path-");
    mkdirSync(join(root, "library"));
    const source = join(root, "来源.txt");
    writeFileSync(source, "来自磁盘的原文");
    const imported = importKnowledge([join(root, "library")], { sourcePath: source });
    expect(readFileSync(imported.path, "utf8")).toBe("来自磁盘的原文");
    expect(imported.sha256).toBe(createHash("sha256").update("来自磁盘的原文").digest("hex"));
  });
});

describe("an address is accepted as it was shown, and a config file is checked by a parser", () => {
  it("reads a reference with the braces the interface writes around it", async () => {
    const repos = sessionWith([encodePromptEnvelope({ source: "user", text: MANUAL })]).repos;
    const source = await readRawSource(`{{${messageRefText("thr-1", MANUAL)}}}`, { repos });
    expect(source.bytes.toString("utf8")).toBe(MANUAL.trim());
    expect(source.ref).toBe(messageRefText("thr-1", MANUAL));
  });

  it("tells whether a YAML or JSON file parses, with the line, and keeps the file exactly as it is", () => {
    const sourceDir = tempDir("jinn-raw-syntax-src-");
    const library = tempDir("jinn-raw-syntax-");
    const broken = join(sourceDir, "broken.stoverride");
    const brokenText = ["name: 蓝桥演示组", "proxy-groups:", "  - name: 蓝桥演示", "    url: [https://a.b/c](https://a.b/c)"].join("\n");
    writeFileSync(broken, brokenText);
    const imported = importKnowledge([library], { sourcePath: broken });
    expect(imported.syntax?.ok).toBe(false);
    expect(imported.syntax?.summary).toContain("第 4 行");
    expect(readFileSync(imported.path, "utf8")).toBe(brokenText);

    const sound = join(sourceDir, "sound.json");
    writeFileSync(sound, "{\n  \"name\": \"蓝桥演示\"\n}\n");
    expect(importKnowledge([library], { sourcePath: sound }).syntax).toEqual({ ok: true, summary: "JSON 语法正确" });

    const notes = join(sourceDir, "notes.md");
    writeFileSync(notes, "# 不是结构化文件");
    expect(importKnowledge([library], { sourcePath: notes }).syntax).toBeNull();
  });
});

describe("the model is told the address of what it was just given", () => {
  it("names the message and the moment it arrived, and only for a bare prompt", () => {
    const note = rawInputRefNote("thr-1", MANUAL, () => new Date("2026-12-18T15:04:14.039Z"));
    expect(note).toContain(`{{${messageRefText("thr-1", MANUAL)}}}`);
    expect(note).toContain("2026-12-18T23:04+08:00");
    expect(rawInputRefNote("thr-1", encodePromptEnvelope({ source: "steer", text: MANUAL }), () => new Date())).toBeNull();
  });
});

describe("the address note is added for a session that can use it, and only then", () => {
  type TurnStart = (event: BeforeAgentStartUserEvent) => BeforeAgentStartEventResult | undefined;
  /** Runs the factory's turn-start handler once and returns what it gave back. */
  const start = (allowed: boolean, prompt: string): unknown => {
    const results: unknown[] = [];
    const event: BeforeAgentStartUserEvent = { type: "before_agent_start", messageType: "user", prompt, systemPrompt: "", systemPromptOptions: {} as never };
    const pi = {
      on: (_type: "before_agent_start", handler: TurnStart) => {
        results.push(handler(event));
        return () => undefined;
      },
    } as unknown as ExtensionAPI;
    createRawInputRefsExtension("thr-1", () => allowed)(pi);
    return results[0];
  };

  it("returns one hidden message right after a bare prompt", () => {
    expect(start(true, MANUAL)).toEqual({
      message: { customType: "jinn_raw_input", display: false, content: [{ type: "text", text: rawInputRefNote("thr-1", MANUAL) }] },
    });
  });

  it("stays silent for a wrapped prompt, which carries its own address, and for a session with no tool that could use one", () => {
    expect(start(true, encodePromptEnvelope({ source: "user", text: MANUAL, authorLabel: "你" }))).toBeUndefined();
    expect(start(true, encodePromptEnvelope({ source: "steer", text: MANUAL }))).toBeUndefined();
    expect(start(false, MANUAL)).toBeUndefined();
  });
});

describe("a historical message can be found again and read in full", () => {
  it("is listed with its address, and reading by address returns the whole text with nothing clamped", async () => {
    const long = Array.from({ length: 40 }, (_value, index) => `第 ${index + 1} 行：保留   空白与“引号”。`).join("\n");
    const { thread, repos } = sessionWith([encodePromptEnvelope({ source: "user", text: long })]);

    const listing = await inspectThreadRun(repos, { threadId: "thr-1", maxMessages: 1 });
    expect(listing).toContain(messageRefText("thr-1", long));
    expect(listing).not.toContain(long);

    const exact = await inspectThreadRun(repos, { messageRef: messageRefText("thr-1", long) });
    expect(JSON.parse(exact.slice(exact.indexOf("{"), exact.lastIndexOf("}") + 1)).text).toBe(long);
  });
});
