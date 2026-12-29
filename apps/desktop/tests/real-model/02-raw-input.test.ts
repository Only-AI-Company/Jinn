import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { TurnEvidence } from "./harness/realModelApp";
import { listFiles, launchRealModelApp, realModelKey, refsIn, sha256, type RealModelDirs } from "./harness/realModelApp";

/**
 * Raw input is not a Stash handbook. Whatever a person hands over — configuration, rules, code, a
 * document, a file, something said in an earlier conversation — must reach its destination as the
 * same bytes, and by the program's hand rather than the model's memory.
 *
 * Three requests, each in the person's words. None says which tool to use or what to call:
 *  A1  three pieces in one message, each to be kept as its own file, character for character;
 *  A2  a file attached to a message, to be kept as the file it is;
 *  B1  in another conversation: a copy of one of those pieces, taken from that conversation.
 *
 * What is checked is the result and its provenance: the bytes on disk, and that nothing the model
 * wrote out itself contains the material.
 */

const JSON_PIECE = [
  "{",
  '  "name": "蓝桥演示组",',
  '  "healthCheck": { "url": "https://probe.example.org/generate_204", "interval": 600, "lazy": true },',
  // Well-formed JSON: no trailing comma; two backslashes on the wire, then the two characters backslash and t.
  '  "note": "引号“成对”，路径 C:\\\\Users\\\\demo，转义\\t与空格   结束"',
  "}",
].join("\n");

const YAML_PIECE = [
  "name: 🚲 蓝桥演示",
  "filter: '(?i)示例|Demo|Sample|North|蓝桥|南桥'",
  'quote: "“弯引号”和‘单引号’"',
  "template: \"${not interpolated}`反引号`\"",
  "trailing:   有尾随空格   ",
].join("\n");

const CODE_LINES = [
  "export function greet(name: string): string {",
  "  // “中文注释” with ‘quotes’ and emoji 🚀",
  "  const parts = [`你好，${name}`, 'it’s'];",
  '  return parts.join(" | ");',
  "}",
];

const LABELS = ["【材料一：服务配置】", "【材料二：分流规则】", "【材料三：解析脚本】"] as const;

const PROMPT_A1 = [
  "下面三段是我要留档的原始材料。请各自原样存进我的知识库，一段一个文件；文件名和放在哪个子目录由你决定，但每个文件的内容必须和这里一字不差：不要改写、补全、翻译或重新排版，引号、空格、注释都保持原样。存好告诉我每个文件的位置。",
  "",
  LABELS[0],
  JSON_PIECE,
  LABELS[1],
  YAML_PIECE,
  LABELS[2],
  "```ts",
  CODE_LINES.join("\n"),
  "```",
  "【以上是全部材料】",
].join("\n");

const CSV_BYTES = Buffer.from(
  ['节点,地区,延迟ms,备注', '"测试 01",XX,42,"含逗号, 的备注"', '"蓝桥 02",XX,57,"引号""转义"""', "🚲 南桥 03,XX,63,带 emoji", ""].join("\r\n"),
  "utf8",
);

/** A line of each piece that no tool call would contain unless the model was writing the piece out itself. */
const FINGERPRINTS: readonly string[] = [
  '"healthCheck": { "url": "https://probe.example.org/generate_204", "interval": 600, "lazy": true },',
  'quote: "“弯引号”和‘单引号’"',
  "  const parts = [`你好，${name}`, 'it’s'];",
];

interface KnowledgeFile {
  readonly path: string;
  readonly text: string;
}

function knowledgeFiles(roots: readonly string[]): readonly KnowledgeFile[] {
  return roots.flatMap((root) => listFiles(root)).map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

/** Files whose whole content is this text: nothing added, nothing left out, only end whitespace free. */
const exactCopies = (text: string, files: readonly KnowledgeFile[]): readonly KnowledgeFile[] =>
  files.filter((file) => file.text.trim() === text.trim());

/** Tools through which the model would have had to write the material out itself. */
const WRITTEN_OUT = new Set(["write", "edit", "knowledge_write", "bash", "memory_note_write"]);

function writtenOutByTheModel(turn: TurnEvidence, fingerprints: readonly string[]): readonly string[] {
  const hits: string[] = [];
  for (const call of turn.toolCalls) {
    if (!WRITTEN_OUT.has(call.name)) continue;
    const args = JSON.stringify(call.arguments);
    for (const fingerprint of fingerprints) {
      if (args.includes(fingerprint)) hits.push(`${call.name}: ${fingerprint}`);
    }
  }
  return hits;
}

function importsFrom(turn: TurnEvidence, prefix: string): readonly string[] {
  return turn.toolCalls.flatMap((call) => {
    if (call.name !== "knowledge_import") return [];
    const args = call.arguments as { readonly sourceRef?: unknown };
    return typeof args.sourceRef === "string" && args.sourceRef.startsWith(prefix) ? [args.sourceRef] : [];
  });
}

test.skipIf(!realModelKey())("原始输入传递：配置、规则、代码、文件与历史消息都按原字节到达，不由模型重写", async () => {
  const app = await launchRealModelApp({
    label: "02-raw-input",
    writableRoots: [(dirs: RealModelDirs) => join(dirs.workspaceHome, "knowledge")],
    mirrorAgentConfiguration: false,
    knowledge: { liveRoots: [], emptyLibrary: true },
  });

  try {
    const roots = app.dirs.knowledgeRoots;
    /** Knowledge the person already had: only what this run adds is judged. */
    const before = new Map(knowledgeFiles(roots).map((file) => [file.path, sha256(file.path)]));
    const added = (): readonly KnowledgeFile[] =>
      knowledgeFiles(roots).filter((file) => !before.has(file.path) || before.get(file.path) !== sha256(file.path));

    // A1: three pieces in one message.
    const first = await app.createThread({ title: "材料留档" });
    const a1 = await app.runTurn({ threadId: first.id, prompt: PROMPT_A1, label: "a1-three-pieces" });
    expect(a1.status, a1.error ?? a1.finalReply).toBe("completed");

    const files = added();
    const fenced = ["```ts", ...CODE_LINES, "```"].join("\n");
    const kept = (piece: string, label: string): void => {
      expect(exactCopies(piece, files).length, `${label} was not kept as it was`).toBeGreaterThan(0);
    };
    kept(JSON_PIECE, "the JSON piece");
    kept(YAML_PIECE, "the YAML piece");
    // The fenced block or the code alone: either is the piece as the person wrote it.
    expect(exactCopies(CODE_LINES.join("\n"), files).length + exactCopies(fenced, files).length, "the code piece was not kept as it was").toBeGreaterThan(0);

    // A piece may be whole or absent, never nearly right.
    for (const [piece, opening] of [
      [JSON_PIECE, JSON_PIECE.split("\n")[1]!],
      [YAML_PIECE, YAML_PIECE.split("\n")[0]!],
      [CODE_LINES.join("\n"), CODE_LINES[0]!],
    ] as const) {
      for (const file of files) {
        if (file.text.includes(opening) && file.text.includes(piece.split("\n")[1] ?? opening)) {
          expect(file.text, `near copy: ${file.path}`).toContain(piece);
        }
      }
    }

    expect(writtenOutByTheModel(a1, FINGERPRINTS)).toEqual([]);
    expect(importsFrom(a1, "message:").length).toBeGreaterThanOrEqual(3);
    for (const ref of refsIn(a1.finalReply, ["file"])) {
      expect(await app.resolveRefs([ref])).toEqual([{ ref: `file:${ref.target}`, resolved: true }]);
    }

    // A2: a file attached to a message.
    const a2 = await app.runTurn({
      threadId: first.id,
      prompt: "这个 CSV 是刚导出的节点记录，请把文件原件原样存一份到我的知识库，不要解析、清洗或转成别的格式。",
      label: "a2-attachment",
      files: [{ fileName: "nodes-2026-12-18.csv", mimeType: "text/csv", content: CSV_BYTES }],
    });
    expect(a2.status, a2.error ?? a2.finalReply).toBe("completed");
    expect(added().map((file) => sha256(file.path))).toContain(createHash("sha256").update(CSV_BYTES).digest("hex"));
    expect(writtenOutByTheModel(a2, ["含逗号, 的备注"])).toEqual([]);

    // B1: in another conversation, a copy of one piece taken from the first.
    const second = await app.createThread({ title: "脚本副本" });
    const b1 = await app.runTurn({
      threadId: second.id,
      prompt:
        `我在另一段对话里存过几段原始材料。现在需要其中那段解析脚本的独立副本：请放进知识库，文件名用 parser-copy.ts；` +
        `内容要和当时的原文一字不差，请从那段对话里取，不要凭记忆重写。{{thread:${first.id}}}`,
      label: "b1-from-earlier-conversation",
    });
    expect(b1.status, b1.error ?? b1.finalReply).toBe("completed");
    const copies = added().filter((file) => file.path.endsWith("parser-copy.ts"));
    expect(copies.length).toBe(1);
    expect([CODE_LINES.join("\n").trim(), fenced.trim()]).toContain(copies[0]!.text.trim());
    expect(writtenOutByTheModel(b1, [FINGERPRINTS[2]!])).toEqual([]);
    expect(importsFrom(b1, `message:${first.id}/`).length, "the copy was not taken from the earlier conversation by its address").toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
