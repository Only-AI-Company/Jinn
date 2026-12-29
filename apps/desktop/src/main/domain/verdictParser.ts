import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { parse as parseYamlStrict } from "yaml";
import { z } from "zod";

/**
 * C05 / architecture §5: the acceptance verdict contract (jinn-verdict-v1). The host injects a
 * read-only target into the review dispatch; the reviewer's FULL final answer is parsed here —
 * exactly one fenced block or one bare JSON object, duplicate keys refused by the yaml parser's
 * JSON schema, unknown fields by zod's strict() — and every field is cross-checked against the
 * injected target. Zero new dependencies: `yaml` and `zod` were already in the lockfile.
 */

export const VERDICT_FENCE = "```jinn-verdict-v1";

/** The read-only target the host injects into a review dispatch (and verifies the verdict against). */
export interface VerdictTarget {
  readonly version: 1;
  readonly taskId: string;
  readonly jobId: string;
  readonly definitionVersion: number;
  readonly deliveryEventId: string;
  readonly manifestSha256: string;
  readonly criteria: readonly { readonly id: string; readonly text: string }[];
}

export interface VerdictItem {
  readonly criterionId: string;
  readonly decision: "pass" | "reject" | "missing";
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
}

export type VerdictParseOutcome =
  | { readonly status: "pass"; readonly items: readonly VerdictItem[] }
  | { readonly status: "reject"; readonly items: readonly VerdictItem[] }
  | { readonly status: "missing"; readonly items: readonly VerdictItem[] }
  | { readonly status: "invalid"; readonly reason: string };

export interface FileIdentity {
  readonly kind: "file" | "text";
  readonly ref: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface DeliveryManifestItem extends FileIdentity {
  readonly purpose: string;
  /** Files only: the REAL re-check path; `ref` may be a relative or display reference. */
  readonly absPath?: string;
  /** Text items only: a >16KB text lives in a controlled blob; smaller ones ride inline. */
  readonly blobPath?: string;
}

/** Fixed field order for the manifest JSON — the hash is only stable if the bytes are. */
export function manifestCanonicalJson(items: readonly DeliveryManifestItem[]): string {
  const sorted = [...items].sort((a, b) => (a.purpose.localeCompare(b.purpose) || a.ref.localeCompare(b.ref)));
  return JSON.stringify(sorted.map((item) => ({
    kind: item.kind,
    purpose: item.purpose,
    ref: item.ref,
    sha256: item.sha256,
    bytes: item.bytes,
    ...(item.blobPath !== undefined ? { blobPath: item.blobPath } : {}),
  })));
}

export function manifestSha256Of(items: readonly DeliveryManifestItem[]): string {
  return createHash("sha256").update(manifestCanonicalJson(items), "utf8").digest("hex");
}

export type FileIdentityResult =
  | { readonly ok: true; readonly identity: FileIdentity }
  | { readonly ok: false; readonly reason: string };

/**
 * Streams a file through SHA-256 while guarding the read against write races: the identity is
 * only accepted when the stat before and the stat after agree (size + mtime). A missing file,
 * an unreadable one, or one that changed under the read fails closed.
 */
export async function computeFileIdentity(ref: string, absPath: string): Promise<FileIdentityResult> {
  let before: { size: number; mtimeMs: number };
  try {
    const stat = statSync(absPath);
    if (!stat.isFile()) return { ok: false, reason: `${ref} 不是普通文件。` };
    before = { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    return { ok: false, reason: `${ref} 无法读取（${error instanceof Error ? error.message : String(error)}）。` };
  }
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(absPath);
      stream.on("data", (chunk: string | Buffer) => {
        hash.update(chunk);
        bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      });
      stream.on("end", () => resolve());
      stream.on("error", reject);
    });
  } catch (error) {
    return { ok: false, reason: `${ref} 读取失败（${error instanceof Error ? error.message : String(error)}）。` };
  }
  let after: { size: number; mtimeMs: number };
  try {
    const stat = statSync(absPath);
    after = { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    return { ok: false, reason: `${ref} 读取后无法确认身份（${error instanceof Error ? error.message : String(error)}）。` };
  }
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    return { ok: false, reason: `${ref} 在读取期间发生了变化；请重新核验。` };
  }
  return { ok: true, identity: { kind: "file", ref, sha256: hash.digest("hex"), bytes } };
}

/** The strict shape of jinn-verdict-v1; unknown fields are refused, not dropped. */
const verdictSchema = z.object({
  version: z.literal(1),
  taskId: z.string().min(1),
  jobId: z.string().min(1),
  definitionVersion: z.number().int().positive(),
  deliveryEventId: z.string().min(1),
  manifestSha256: z.string().min(1),
  items: z.array(z.object({
    criterionId: z.string().min(1),
    decision: z.enum(["pass", "reject", "missing"]),
    reason: z.string().trim().min(1),
    evidenceRefs: z.array(z.string().trim().min(1)),
  })).min(1),
}).strict();

export type ExtractResult =
  | { readonly ok: true; readonly rawJson: string }
  | { readonly ok: false; readonly reason: string };

/** Accepts one bare JSON object or exactly one LINE-START jinn-verdict-v1 fence; zero or many fail.
 * A mid-prose mention of the fence name never opens a block. */
export function extractVerdictJson(answerText: string): ExtractResult {
  const text = answerText.trim();
  if (!text) return { ok: false, reason: "验收答复为空。" };
  const fence = VERDICT_FENCE;
  const lineStarts = new Set<number>();
  {
    let at = 0;
    for (const line of text.split("\n")) {
      lineStarts.add(at);
      at += line.length + 1;
    }
  }
  const openers: number[] = [];
  for (let at = text.indexOf(fence); at !== -1; at = text.indexOf(fence, at + fence.length)) {
    if (lineStarts.has(at)) openers.push(at);
  }
  if (openers.length === 0) {
    // No line-start fence: the WHOLE answer must be one JSON object, nothing else.
    if (!text.startsWith("{") || !text.endsWith("}")) {
      return { ok: false, reason: "验收答复既不是单个 JSON 对象，也没有行首的 jinn-verdict-v1 围栏块。" };
    }
    return { ok: true, rawJson: text };
  }
  if (openers.length > 1) return { ok: false, reason: "验收答复包含多个 jinn-verdict-v1 围栏块；只接受恰好一个。" };
  const first = openers[0]!;
  const close = text.indexOf("```", first + fence.length);
  if (close === -1) return { ok: false, reason: "jinn-verdict-v1 围栏块未闭合。" };
  const inner = text.slice(first + fence.length, close).trim();
  if (!inner.startsWith("{") || !inner.endsWith("}")) {
    return { ok: false, reason: "围栏块内必须是单个 JSON 对象。" };
  }
  return { ok: true, rawJson: inner };
}

export type VerifyResult =
  | { readonly ok: true; readonly outcome: Exclude<VerdictParseOutcome, { status: "invalid" }> }
  | { readonly ok: false; readonly reason: string };

/** Parses and cross-checks one verdict against the injected target; every failure says why. */
export function verifyVerdict(rawJson: string, target: VerdictTarget, outputComplete: boolean): VerifyResult {
  if (!outputComplete) {
    return { ok: false, reason: "验收答复的完整原文无法证明（截断或缺失）；按契约留待核对，不作为任何判定。" };
  }
  let parsed: unknown;
  try {
    // The yaml JSON schema throws on duplicate keys — exactly what JSON.parse would silently swallow.
    parsed = parseYamlStrict(rawJson, { schema: "json" });
  } catch (error) {
    return { ok: false, reason: `验收回执 JSON 无法严格解析（${error instanceof Error ? error.message : String(error)}）；留待核对。` };
  }
  const shaped = verdictSchema.safeParse(parsed);
  if (!shaped.success) {
    const issue = shaped.error.issues[0];
    return { ok: false, reason: `验收回执结构不合格（${issue?.path.join(".") || "顶层"}：${issue?.message ?? "未知"}）；留待核对。` };
  }
  const v = shaped.data;
  if (v.version !== target.version) return { ok: false, reason: `回执版本 ${v.version} 与契约 ${target.version} 不符；留待核对。` };
  if (v.taskId !== target.taskId) return { ok: false, reason: "回执 taskId 与验收目标不符；疑似伪造或过期，留待核对。" };
  if (v.jobId !== target.jobId) return { ok: false, reason: "回执 jobId 与验收目标不符；疑似伪造或过期，留待核对。" };
  if (v.definitionVersion !== target.definitionVersion) {
    return { ok: false, reason: "回执 definitionVersion 与当前定义版本不符（旧交付）；留待核对。" };
  }
  if (v.deliveryEventId !== target.deliveryEventId) {
    return { ok: false, reason: "回执 deliveryEventId 与当前交付不符（旧交付）；留待核对。" };
  }
  if (v.manifestSha256 !== target.manifestSha256) {
    return { ok: false, reason: "回执 manifestSha256 与交付清单不符（交付可能已被替换）；留待核对。" };
  }
  // Every criterion exactly once, in any order; no extras.
  const byId = new Map<string, VerdictItem>();
  for (const item of v.items) {
    if (byId.has(item.criterionId)) return { ok: false, reason: `回执对标准 ${item.criterionId} 重复判定；留待核对。` };
    byId.set(item.criterionId, item);
  }
  for (const criterion of target.criteria) {
    if (!byId.has(criterion.id)) {
      return { ok: false, reason: `回执缺少标准 ${criterion.id} 的判定；留待核对。` };
    }
  }
  if (byId.size !== target.criteria.length) {
    const extras = [...byId.keys()].filter((id) => !target.criteria.some((c) => c.id === id));
    return { ok: false, reason: `回执包含契约之外的标准判定（${extras.join("、")}）；留待核对。` };
  }
  const items = v.items.map((item) => byId.get(item.criterionId)!);
  // Evidence discipline: a pass or reject must cite THIS review's evidence; missing may be empty.
  for (const item of items) {
    if (item.decision !== "missing" && item.evidenceRefs.length === 0) {
      return { ok: false, reason: `标准 ${item.criterionId} 的 ${item.decision} 判定没有可核验证据引用；留待核对。` };
    }
  }
  if (items.some((item) => item.decision === "reject")) return { ok: true, outcome: { status: "reject", items } };
  if (items.some((item) => item.decision === "missing")) return { ok: true, outcome: { status: "missing", items } };
  return { ok: true, outcome: { status: "pass", items } };
}

/** One call: extract then verify. The combined entry the reconciler uses. */
export function parseAndVerifyVerdict(answerText: string, target: VerdictTarget, outputComplete: boolean): VerdictParseOutcome {
  const extracted = extractVerdictJson(answerText);
  if (!extracted.ok) return { status: "invalid", reason: extracted.reason };
  const verified = verifyVerdict(extracted.rawJson, target, outputComplete);
  if (!verified.ok) return { status: "invalid", reason: verified.reason };
  return verified.outcome;
}

/** SHA-256 over a pure-text delivery item (UTF-8), for inline small texts. */
export function textIdentity(ref: string, text: string): FileIdentity {
  const bytes = Buffer.from(text, "utf8");
  return { kind: "text", ref, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

/** The deterministic acceptance-contract prompt the host injects into a review dispatch. */
export function buildAcceptanceContract(target: VerdictTarget): string {
  return [
    "## 验收目标契约（jinn-verdict-v1 · version 1 · 宿主注入，请勿改写）",
    "```json",
    JSON.stringify({
      version: target.version,
      taskId: target.taskId,
      jobId: target.jobId,
      definitionVersion: target.definitionVersion,
      deliveryEventId: target.deliveryEventId,
      manifestSha256: target.manifestSha256,
      criteria: target.criteria.map((criterion) => ({ id: criterion.id, text: criterion.text })),
    }, null, 2),
    "```",
    "请逐项核验上述标准，并用恰好一个 ```jinn-verdict-v1 围栏块给出结论 JSON：",
    '字段：version(=1)、taskId、jobId、definitionVersion、deliveryEventId、manifestSha256（照抄契约）、',
    "items: [{ criterionId, decision: pass|reject|missing, reason, evidenceRefs }]（每项恰好一次；",
    "pass/reject 必须引用本次审查中可核验的证据，missing 可不引用）。不要输出其他 JSON。",
  ].join("\n");
}
