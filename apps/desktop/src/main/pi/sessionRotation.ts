import type { SessionManager } from "@earendil-works/pi-coding-agent";

export const SESSION_ROTATION_SOFT_LIMIT_BYTES = 10 * 1024 * 1024;
export const SESSION_HANDOFF_MARKER = "[Jinn session handoff]";

export function sessionFileNeedsRotation(sizeBytes: number, thresholdBytes = SESSION_ROTATION_SOFT_LIMIT_BYTES): boolean {
  return Number.isFinite(sizeBytes) && sizeBytes >= thresholdBytes;
}

export function buildSessionHandoff(
  summary: string,
  manager: Pick<SessionManager, "getBranch">,
  firstKeptEntryId: string | null,
  maxRecentMessages = 12,
  // S0: the ACTIVE WORK anchor read from SQLite at rotation time (empty when nothing is in flight).
  activeWork?: string,
): string {
  const branch = manager.getBranch();
  const boundary = firstKeptEntryId ? branch.findIndex((entry) => entry.id === firstKeptEntryId) : -1;
  const retained = boundary >= 0 ? branch.slice(boundary) : branch.slice(-maxRecentMessages);
  const recent = retained.filter((entry) => entry.type === "message").slice(-maxRecentMessages).map((entry) => {
    const message = entry.message;
    if (!("content" in message) || (message.role !== "user" && message.role !== "assistant")) return "";
    const content = typeof message.content === "string"
      ? message.content
      : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return content.trim() ? `${message.role}: ${content.trim()}` : "";
  }).filter(Boolean);
  const activeWorkBlock = activeWork?.trim() ?? "";
  return [
    SESSION_HANDOFF_MARKER,
    "这是 Jinn 在旧 Pi Session 完成后生成的上下文交接，不是新的用户任务。继续遵守原有目标、约束与安全边界。",
    "旧 Session 的 Pi compaction 摘要：",
    summary.trim(),
    // The compaction summary may drop what is still owed; the anchor is read live from SQLite.
    ...(activeWorkBlock ? [activeWorkBlock] : []),
    recent.length ? "摘要边界之后保留的近期对话：" : "",
    ...recent,
  ].filter(Boolean).join("\n\n");
}
