import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { checkReadPathPolicy } from "../safety/pathPolicy";
import { redactLikelySecrets } from "../storage/redaction";

const MAX_FILES = 20;
const MAX_BYTES = 32 * 1024 * 1024;
const EXCLUDED = new Set([".jinn-partner-context", "node_modules", ".git", "dist", "build", "out", "coverage",
  ".cache", "cache", ".next", ".turbo", ".pytest_cache", ".venv", "target", "__pycache__"]);

export interface WorkflowDeliveryItem {
  readonly purpose: string;
  readonly ref: string;
  readonly absPath?: string;
  readonly text?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** Check the lexical path before resolving links, including links in intermediate directories. */
function readableFile(raw: string, cwd: string, homeDir: string): WorkflowDeliveryItem {
  if (!raw.trim() || raw.includes("\0")) throw new Error("交付路径为空或无效。");
  const root = resolve(cwd);
  const lexical = resolve(root, raw);
  if (!inside(root, lexical)) throw new Error("交付路径越出工作区。");
  const policy = checkReadPathPolicy(lexical, root, homeDir);
  if (!policy.allowed) throw new Error(policy.reason ?? "交付路径受保护。");
  let cursor = root;
  for (const part of relative(root, lexical).split(sep)) {
    cursor = resolve(cursor, part);
    if (lstatSync(cursor).isSymbolicLink()) throw new Error("交付路径不能包含符号链接。");
  }
  const canonical = realpathSync(lexical);
  if (!inside(realpathSync(root), canonical)) throw new Error("交付文件越出工作区。");
  const stat = lstatSync(canonical);
  if (!stat.isFile()) throw new Error("交付路径必须是普通文件。");
  if (stat.size > MAX_BYTES) throw new Error("交付文件超过 32 MiB。");
  return { purpose: "交付文件", ref: relative(root, lexical), absPath: canonical };
}

export async function extractWorkflowDelivery(input: {
  readonly cwd: string;
  readonly homeDir: string;
  readonly answer: { readonly text: string; readonly outputComplete: boolean } | null;
  readonly artifacts: readonly string[];
  readonly kind: "code" | "text";
}): Promise<readonly WorkflowDeliveryItem[]> {
  if (!input.answer?.outputComplete) return [];
  const blocks = [...input.answer.text.matchAll(/```jinn-delivery-v1\s*\n([\s\S]*?)\n```/gu)];
  if (input.answer.text.includes("```jinn-delivery-v1") && blocks.length === 0) {
    throw new Error("交付宣言未闭合。");
  }
  if (blocks.length > 1) throw new Error("交付宣言存在歧义。");
  if (blocks.length === 1) {
    let declaration: unknown;
    try { declaration = JSON.parse(blocks[0]![1]!); } catch { throw new Error("交付宣言不是有效 JSON。"); }
    if (!record(declaration) || !Array.isArray(declaration.items) || declaration.items.length > MAX_FILES) {
      throw new Error("交付宣言格式无效或超过 20 项。");
    }
    const items: WorkflowDeliveryItem[] = [];
    for (const item of declaration.items as unknown[]) {
      if (!record(item) || typeof item.purpose !== "string" || !item.purpose.trim()) throw new Error("交付项缺少用途。");
      if (item.kind === "file" && typeof item.path === "string") {
        items.push({ ...readableFile(item.path, input.cwd, input.homeDir), purpose: item.purpose.trim() });
      } else if (item.kind === "text" && typeof item.text === "string" && item.text.trim() &&
                 typeof item.ref === "string" && item.ref.trim()) {
        items.push({ purpose: item.purpose.trim(), ref: item.ref.trim(), text: item.text });
      } else throw new Error("交付项格式无效。");
    }
    if (new Set(items.map(item => item.ref)).size !== items.length) throw new Error("交付引用重复。");
    return items;
  }
  if (input.kind === "text") {
    return input.answer.text.trim() ? [{ purpose: "任务结果", ref: "交付报告.md", text: input.answer.text.trim() }] : [];
  }
  const files = [...new Set(input.artifacts)].filter(path => !path.split(/[\\/]/u).some(part => EXCLUDED.has(part)));
  const items: WorkflowDeliveryItem[] = [];
  for (const file of files) {
    try { items.push(readableFile(file, input.cwd, input.homeDir)); }
    catch (error) {
      if (error instanceof Error && error.message === "交付文件超过 32 MiB。") continue;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (items.length > MAX_FILES) throw new Error("交付文件超过 20 个，请明确指定交付范围。");
  }
  return items;
}

/** Unknown tools and shell commands cannot be assumed read-only. */
export function isWorkflowReadOnlyEvidenceTool(name: string, kind?: string | null): boolean {
  return ["read", "find", "grep", "ls"].includes(name) || kind === "read" || kind === "search";
}

/** Only recorded read-only tool calls and results are included. */
export function collectWorkflowExecutionEvidence(branch: readonly SessionEntry[]): string {
  const calls = new Map<string, { name: string; args: string; failed: boolean | null }>();
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type !== "toolCall" || !isWorkflowReadOnlyEvidenceTool(part.name)) continue;
        calls.set(part.id, { name: part.name, args: redactLikelySecrets(JSON.stringify(part.arguments) ?? "").slice(0, 500), failed: null });
      }
    } else if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId);
      if (call) call.failed = message.isError;
    }
  }
  const failures = [...calls.values()].filter(call => call.failed === true).length;
  const lines = [...calls.values()].slice(-30).map(call => `${call.name} ${call.args} [${call.failed === null ? "未记录结果" : call.failed ? "失败" : "成功"}]`);
  return `记录工具调用 ${calls.size} 次，失败 ${failures} 次。\n${lines.join("\n")}`.slice(0, 12000);
}
