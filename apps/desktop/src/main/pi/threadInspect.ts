import type { ChatHistoryMessage } from "@shared/chatStream";
import { parseResourceRefLoose } from "@shared/resourceRefs";
import { loadChatHistoryFromSessionFile } from "./sessionHistory";
import { messageDigest } from "./envelope";
import { findStoredMessage, type StoredMessage } from "./messageEntries";
import type { JinnRepositories } from "../storage/repositories";

export interface ThreadInspectInput {
  readonly rhythmId?: string;
  readonly threadId?: string;
  readonly taskId?: string;
  readonly runId?: string;
  readonly runsOnly?: boolean;
  readonly cursor?: string;
  readonly maxMessages?: number;
  /** Optional keyword(s) to search across the full conversation history instead of only reading the tail. */
  readonly query?: string;
  /** List recent conversations (title, short plan/decision excerpt, pending approvals, open tasks) from the last N days without knowing a threadId. */
  readonly recentDays?: number;
  /** Read one message whole, by its `message:<thread>/<digest>` address, instead of the listing. */
  readonly messageRef?: string;
  /** Character offset into that message, for the page after `nextOffset`. */
  readonly offset?: number;
}

/** One page of an exact message stays under the tool's text budget with its JSON wrapping. */
const MESSAGE_PAGE_BYTES = 9_000;

/**
 * A whole message, exactly as stored. The listing above is for finding a message: excerpts,
 * whitespace collapsed. Once the model knows which one it needs, this is the text itself, in
 * pages, so it can be read in full or handed to an import by address.
 */
async function readMessageReport(
  repos: Pick<JinnRepositories, "getThread">,
  messageRef: string,
  offset: number,
): Promise<string> {
  const parsed = parseResourceRefLoose(messageRef);
  if (parsed?.kind !== "message") {
    return `「${messageRef}」不是消息引用；应形如 message:<对话 id>/<消息地址>。没有读取任何内容。`;
  }
  const separator = parsed.target.lastIndexOf("/");
  const thread = await repos.getThread(parsed.target.slice(0, separator));
  if (!thread) return `没有找到对话 ${parsed.target.slice(0, separator)}；它可能已被删除。没有读取任何内容。`;
  let message: StoredMessage;
  try {
    message = findStoredMessage(thread, parsed.target.slice(separator + 1));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  let end = message.text.length;
  while (end > offset && Buffer.byteLength(message.text.slice(offset, end), "utf8") > MESSAGE_PAGE_BYTES) {
    end = offset + Math.floor((end - offset) / 2);
  }
  // Never cut between the two halves of one character.
  if (end > offset && message.text.charCodeAt(end - 1) >= 0xd800 && message.text.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return JSON.stringify({
    ref: message.ref,
    threadId: thread.id,
    threadTitle: thread.title,
    source: message.source,
    authorLabel: message.authorLabel,
    timestamp: message.timestamp,
    chars: message.text.length,
    lines: message.text.split(/\r\n|\n|\r/u).length,
    offset,
    nextOffset: end < message.text.length ? end : null,
    text: message.text.slice(offset, end),
  });
}

function clamp(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

function excerptAroundTerms(text: string, terms: readonly string[], maxChars = 600): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= maxChars) return clean;
  const lower = clean.toLocaleLowerCase();
  let at = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (at < 0 || idx < at)) at = idx;
  }
  if (at < 0) return `${clean.slice(0, maxChars - 1)}…`;
  const start = Math.max(0, at - 120);
  const end = Math.min(clean.length, start + maxChars);
  return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

function tokenizeQuery(raw: string): readonly string[] {
  const trimmed = raw.trim().toLocaleLowerCase();
  if (!trimmed) return [];
  const parts = trimmed.split(/\s+/u).filter(Boolean);
  return parts.length > 0 ? [...new Set(parts)] : [trimmed];
}

function searchableTextOf(msg: ChatHistoryMessage): string {
  const parts: string[] = [msg.text];
  for (const step of msg.steps ?? []) {
    parts.push(step.toolName, step.summary);
    if (step.argsPreview) parts.push(step.argsPreview);
    if (step.outputPreview) parts.push(step.outputPreview);
  }
  return parts.join("\n").toLocaleLowerCase();
}

function formatMessageEntry(
  msg: ChatHistoryMessage,
  position: number,
  total: number,
  terms: readonly string[],
  threadId: string,
): string {
  const lines: string[] = [`[#${position}/${total}] ${msg.role} (${msg.authorName}) ${msg.createdAt}`];
  if (msg.steps && msg.steps.length > 0) {
    const failed = msg.steps.filter((s) => s.status === "error" || s.status === "interrupted");
    lines.push(`  工具步骤：共 ${msg.steps.length} 步（异常 ${failed.length} 步）`);
    const relevantSteps =
      terms.length > 0
        ? msg.steps.filter((step) => {
            const hay = `${step.toolName}\n${step.summary}\n${step.argsPreview ?? ""}\n${step.outputPreview ?? ""}`.toLocaleLowerCase();
            return terms.some((term) => hay.includes(term));
          })
        : msg.steps.slice(-10);
    for (const step of (relevantSteps.length > 0 ? relevantSteps : msg.steps.slice(-5)).slice(-10)) {
      const detail =
        (step.status !== "done" || terms.length > 0) && step.outputPreview
          ? ` — ${terms.length > 0 ? excerptAroundTerms(step.outputPreview, terms, 240) : clamp(step.outputPreview, 180)}`
          : "";
      lines.push(`  - [${step.status}] ${step.toolName}: ${clamp(step.summary, 140)}${detail}`);
    }
  }
  if (msg.text.trim()) {
    lines.push(`  正文：${terms.length > 0 ? excerptAroundTerms(msg.text, terms, 600) : clamp(msg.text, 500)}`);
    // The excerpt is for recognising the message; the address leads to the original.
    lines.push(`  原文引用：{{message:${threadId}/${messageDigest(msg.text)}}}（${msg.text.length} 字符，用 messageRef 按原文整段读取）`);
  }
  return lines.join("\n");
}

const PLAN_SIGNAL_RE = /(方案|计划|决定|拍板|结论|下一步|待办|审批|执行|提案|重构|发布|报价)/u;

function summarizeThreadHistory(sessionPath: string): readonly string[] {
  const history = loadChatHistoryFromSessionFile(sessionPath, "助手");
  if (history.length === 0) return [];
  const lines: string[] = [];
  const firstUserIdx = history.findIndex((m) => m.role === "user" && m.text.trim().length > 0);
  if (firstUserIdx >= 0) {
    lines.push(`  首句：${clamp(history[firstUserIdx]!.text, 120)}`);
  }
  let signalIdx = -1;
  let signalMatch = "";
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (i === firstUserIdx) continue;
    const text = history[i]!.text.trim();
    const matched = text ? PLAN_SIGNAL_RE.exec(text) : null;
    if (matched) {
      signalIdx = i;
      signalMatch = matched[0];
      break;
    }
  }
  if (signalIdx >= 0) {
    const m = history[signalIdx]!;
    lines.push(`  方案/结论线索 [#${signalIdx + 1}/${history.length} ${m.role}]：${excerptAroundTerms(m.text, [signalMatch.toLocaleLowerCase()], 180)}`);
  } else {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (i === firstUserIdx) continue;
      const m = history[i]!;
      if (m.text.trim()) {
        lines.push(`  末轮 [#${i + 1}/${history.length} ${m.role}]：${clamp(m.text, 150)}`);
        break;
      }
    }
  }
  return lines;
}

async function inspectRecentTimeline(
  repos: Partial<Pick<JinnRepositories, "listThreads" | "listPendingApprovals" | "listContextTasks">>,
  recentDays: number,
  maxThreads: number,
): Promise<string> {
  const days = Math.max(1, Math.min(90, Math.floor(recentDays)));
  const limit = Math.max(1, Math.min(20, Math.floor(maxThreads)));
  const cutoffMs = Date.now() - days * 86_400_000;

  const [allThreads, pendingApprovals, openTasks] = await Promise.all([
    repos.listThreads ? repos.listThreads() : Promise.resolve([]),
    repos.listPendingApprovals ? repos.listPendingApprovals() : Promise.resolve([]),
    repos.listContextTasks ? repos.listContextTasks({ openOnly: true, limit: 30 }) : Promise.resolve([]),
  ]);

  const approvalsByThread = new Map<string, (typeof pendingApprovals)[number][]>();
  for (const approval of pendingApprovals) {
    const bucket = approvalsByThread.get(approval.threadId) ?? [];
    bucket.push(approval);
    approvalsByThread.set(approval.threadId, bucket);
  }
  const tasksByThread = new Map<string, (typeof openTasks)[number][]>();
  for (const task of openTasks) {
    if (!task.threadId) continue;
    const bucket = tasksByThread.get(task.threadId) ?? [];
    bucket.push(task);
    tasksByThread.set(task.threadId, bucket);
  }

  const threadById = new Map(allThreads.map((t) => [t.id, t] as const));
  const recentThreads = [...allThreads]
    .filter((t) => {
      const updatedMs = Date.parse(t.updatedAt);
      return (Number.isFinite(updatedMs) && updatedMs >= cutoffMs) || approvalsByThread.has(t.id);
    })
    .sort((a, b) => {
      const tb = Date.parse(b.updatedAt);
      const ta = Date.parse(a.updatedAt);
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    })
    .slice(0, limit);

  const sections: string[] = [];

  if (pendingApprovals.length > 0) {
    sections.push(
      [
        `## 待审批事项（共 ${pendingApprovals.length} 条，优先排查「忘了批准」）`,
        ...pendingApprovals.slice(0, 10).map((a) => {
          const title = threadById.get(a.threadId)?.title;
          return `- [${a.createdAt}] ${a.toolName}：${clamp(a.actionSummary, 140)} (threadId=${a.threadId}${title ? `「${clamp(title, 40)}」` : ""}, approval=${a.id})`;
        }),
      ].join("\n"),
    );
  }

  if (recentThreads.length > 0) {
    const lines: string[] = [`## 最近 ${days} 天对话时间线（展示 ${recentThreads.length} 条，按最近活跃倒序）`];
    for (const thread of recentThreads) {
      const ws = thread.workspacePath ? `, workspace=${thread.workspacePath}` : "";
      const goal = thread.goalId ? `, goal=${thread.goalId}` : "";
      lines.push(`- [${thread.updatedAt}] ${thread.title} (threadId=${thread.id}, state=${thread.state}${goal}${ws})`);
      lines.push(...summarizeThreadHistory(thread.piSessionPath));
      for (const approval of (approvalsByThread.get(thread.id) ?? []).slice(0, 3)) {
        lines.push(`  待审批：[${approval.createdAt}] ${approval.toolName} — ${clamp(approval.actionSummary, 140)} (approval=${approval.id})`);
      }
      for (const task of (tasksByThread.get(thread.id) ?? []).slice(0, 3)) {
        const next = task.nextAction ? ` · 下一步：${clamp(task.nextAction, 80)}` : "";
        lines.push(`  未完成任务：[${task.status}] ${clamp(task.title, 100)} (${task.id})${next}`);
      }
    }
    sections.push(lines.join("\n"));
  } else {
    sections.push(`## 最近 ${days} 天对话时间线\n（近 ${days} 天内暂无对话记录）`);
  }

  const shownThreadIds = new Set(recentThreads.map((t) => t.id));
  const otherOpenTasks = openTasks.filter((t) => !t.threadId || !shownThreadIds.has(t.threadId)).slice(0, 6);
  if (otherOpenTasks.length > 0) {
    sections.push(
      [
        `## 其他未完成任务（${otherOpenTasks.length} 条）`,
        ...otherOpenTasks.map(
          (t) =>
            `- [${t.status}] ${clamp(t.title, 100)} (${t.id}${t.threadId ? `, threadId=${t.threadId}` : ""}${t.goalId ? `, goal=${t.goalId}` : ""})${t.nextAction ? ` · 下一步：${clamp(t.nextAction, 80)}` : ""}`,
        ),
      ].join("\n"),
    );
  }

  sections.push(
    "提示：锁定候选后，请调用 thread_inspect(threadId=..., query=...) 查看该会话历史，并用返回的 messageRef 分页读取完整原文；如需核对交付文件，配合 artifact_list(runId=...)。",
  );
  return sections.join("\n\n");
}

/**
 * Bounded, read-only diagnostic and historical lookup view of a conversation or scheduled rhythm:
 * thread metadata (bound workspaces), recent `run_telemetry` rows (tool calls, errors, duration),
 * and either the latest messages or keyword-matched excerpts across the entire Pi JSONL transcript.
 * Also supports a lightweight `recentDays` timeline digest (recent threads, plan cues, pending approvals, open tasks).
 */
export async function inspectThreadRun(
  repos: Pick<JinnRepositories, "getRhythm" | "getThread" | "getThreadByRhythmId" | "pageRunTelemetry"> &
    Partial<Pick<JinnRepositories, "listThreads" | "listPendingApprovals" | "listContextTasks">>,
  input: ThreadInspectInput,
): Promise<string> {
  if (input.messageRef?.trim()) return readMessageReport(repos, input.messageRef.trim(), Math.max(0, Math.floor(input.offset ?? 0)));
  if (typeof input.recentDays === "number" && Number.isFinite(input.recentDays) && input.recentDays > 0 && !input.threadId?.trim() && !input.rhythmId?.trim()) {
    return inspectRecentTimeline(repos, input.recentDays, input.maxMessages ?? 12);
  }
  if (input.runId?.trim() || input.taskId?.trim() || input.runsOnly === true || input.cursor) {
    const page=await repos.pageRunTelemetry({runId:input.runId?.trim(),taskId:input.taskId?.trim(),
      threadId:input.threadId?.trim(),rhythmId:input.rhythmId?.trim(),cursor:input.cursor,limit:5});
    return JSON.stringify({...page,items:page.items.map(run=>({
      id:run.id,threadId:run.threadId,taskId:run.taskId??null,goalId:run.goalId??null,rhythmId:run.rhythmId??null,
      status:run.status,triggerSource:run.triggerSource,modelId:clamp(run.modelId,200),
      startedAt:run.startedAt??run.createdAt,finishedAt:run.finishedAt??null,durationMs:run.durationMs,
      toolCalls:run.toolCalls,toolErrors:run.toolErrors,blockedToolCalls:run.blockedToolCalls,rejectedToolCalls:run.rejectedToolCalls,
      lastStepSummary:run.lastStepSummary?clamp(run.lastStepSummary,300):null,totalInputTokens:run.totalInputTokens,totalOutputTokens:run.totalOutputTokens,
    })),note:"执行结束状态不等于任务验收。通过 artifact_list(runId=该记录 id) 查询实际产物记录。"});
  }
  const requestedRhythmId = input.rhythmId?.trim();
  let targetThreadId = input.threadId?.trim() ?? "";
  let rhythmHeader: string | null = null;

  if (requestedRhythmId) {
    const rhythm = await repos.getRhythm(requestedRhythmId);
    if (!rhythm) return `未找到定时任务 ${requestedRhythmId}。`;
    // The lane is found through the relation; `lastThreadId` stays the fresher pointer when present.
    targetThreadId = rhythm.lastThreadId ?? (await repos.getThreadByRhythmId(rhythm.id))?.id ?? "";
    rhythmHeader = [
      `定时任务：${rhythm.title} (${rhythm.id})`,
      `状态：enabled=${rhythm.enabled} · lastStatus=${rhythm.lastStatus ?? "无"} · 连续失败=${rhythm.consecutiveFailures}`,
      `绑定目标：${rhythm.goalId ?? "无（未绑定 Goal，默认无本地工作目录）"}`,
      rhythm.lastError ? `最近错误：${clamp(rhythm.lastError, 240)}` : null,
    ]
      .filter((line): line is string => line !== null)
      .join("\n");
  }

  if (!targetThreadId) {
    return "请提供 threadId 或 rhythmId。";
  }

  const thread = await repos.getThread(targetThreadId);
  if (!thread) {
    return rhythmHeader
      ? `${rhythmHeader}\n\n尚未找到对应对话记录（${targetThreadId}），可能尚未执行过。`
      : `未找到对话 ${targetThreadId}。`;
  }

  const workspaces =
    thread.workspacePaths.length > 0
      ? thread.workspacePaths
      : thread.workspacePath
        ? [thread.workspacePath]
        : [];
  const threadHeader = [
    `对话：${thread.title} (${thread.id})`,
    `状态：${thread.state} · 绑定目标：${thread.goalId ?? "无"}`,
    `授权工作目录：${workspaces.length > 0 ? workspaces.join("、") : "无"}`,
  ].join("\n");

  const runPage = await repos.pageRunTelemetry({threadId:thread.id,limit:5});
  const runs = runPage.items;
  const runsSection =
    runs.length > 0
      ? [
          `## 最近运行记录（共 ${runPage.total} 次，显示最近 ${runs.length} 次；完整分页 use runsOnly=true）`,
          ...runs.map((run) => {
            const secs = Math.round(run.durationMs / 1000);
            const errPart =
              run.toolErrors > 0 || run.blockedToolCalls > 0 || run.rejectedToolCalls > 0
                ? ` · 失败=${run.toolErrors} 拦截=${run.blockedToolCalls} 拒绝=${run.rejectedToolCalls} (${run.errorBreakdownJson})`
                : "";
            return `- [${run.createdAt}] ${run.id}${run.taskId?` · task:${run.taskId}`:""} ${run.status} (${run.triggerSource}, ${run.modelId}, ${secs}s, 工具调用=${run.toolCalls}${errPart})${run.lastStepSummary ? ` · 末步：${clamp(run.lastStepSummary, 120)}` : ""}`;
          }),
        ].join("\n")
      : "## 最近运行记录 (run_telemetry)\n（暂无记录）";

  const limit = Math.max(1, Math.min(20, Math.floor(input.maxMessages ?? (input.query?.trim() ? 8 : 6))));
  const history = loadChatHistoryFromSessionFile(thread.piSessionPath, "助手");
  const query = input.query?.trim() ?? "";
  const terms = tokenizeQuery(query);

  let messagesSection: string;
  if (history.length === 0) {
    messagesSection = "## 对话记录\n（会话文件为空或尚未产生消息）";
  } else if (terms.length > 0) {
    const scored = history
      .map((msg, index) => {
        const hay = searchableTextOf(msg);
        const hits = terms.filter((term) => hay.includes(term)).length;
        return { msg, index, hits };
      })
      .filter((item) => item.hits > 0);
    const exactAll = scored.filter((item) => item.hits === terms.length);
    const chosen = (exactAll.length > 0 ? exactAll : scored)
      .sort((a, b) => b.hits - a.hits || b.index - a.index)
      .slice(0, limit)
      .sort((a, b) => a.index - b.index);
    messagesSection =
      chosen.length > 0
        ? [
            `## 对话历史关键词命中（共 ${exactAll.length > 0 ? exactAll.length : scored.length} 条命中「${query}」，展示 ${chosen.length} 条 / 全文共 ${history.length} 条）`,
            ...chosen.map(({ msg, index }) => formatMessageEntry(msg, index + 1, history.length, terms, thread.id)),
          ].join("\n")
        : `## 对话历史关键词命中\n（在全文 ${history.length} 条消息中未找到包含「${query}」的内容）`;
  } else {
    const startOffset = Math.max(0, history.length - limit);
    const tail = history.slice(startOffset);
    messagesSection = [
      `## 最近 ${tail.length}/${history.length} 条对话与工具步骤`,
      ...tail.map((msg, idx) => formatMessageEntry(msg, startOffset + idx + 1, history.length, [], thread.id)),
    ].join("\n");
  }

  return [rhythmHeader, threadHeader, runsSection, messagesSection].filter(Boolean).join("\n\n");
}
