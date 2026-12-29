import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import type { ThreadGravityState, ThreadRecord } from "@shared/domain";
import { extractEnvelopeAttachmentMetas } from "./envelope";
import { canonicalizeToolPath, isPathInsideWorkspaces } from "../safety/pathPolicy";
import type { JinnPaths } from "../storage/paths";
import type { JinnRepositories } from "../storage/repositories";

/**
 * The single writer of `threads.state` and of the files a thread owns. Everything else that needs a
 * state change goes through `reconcileThreadState` — never by writing the column directly.
 */

export interface ThreadStateSource {
  readonly repos: JinnRepositories;
  /** In-memory fact: is a boss turn of this thread running in this process right now? */
  readonly isBossRunning: (threadId: string) => boolean;
}

/**
 * Derives state strictly from 3 facts with priority: archived > waiting > active > idle.
 */
export async function reconcileThreadState(source: ThreadStateSource, threadId: string): Promise<ThreadGravityState> {
  const thread = await source.repos.getThread(threadId);
  if (!thread) return "idle";
  if (thread.state === "archived") return "archived";

  const pendingApprovals = await source.repos.listPendingApprovals(threadId);
  let next: ThreadGravityState;
  if (pendingApprovals.length > 0) {
    next = "waiting";
  } else {
    const partnerJobs = await source.repos.listPartnerJobs(threadId);
    const workerRunning = partnerJobs.some((job) => job.status === "queued" || job.status === "running");
    next = source.isBossRunning(threadId) || workerRunning ? "active" : "idle";
  }

  if (next !== thread.state) {
    await source.repos.updateThreadState(threadId, next);
  }
  return next;
}

export async function setThreadArchived(
  source: ThreadStateSource,
  threadId: string,
  archived: boolean,
): Promise<ThreadRecord | null> {
  const thread = await source.repos.getThread(threadId);
  if (!thread) return null;
  if (archived) {
    await source.repos.updateThreadState(threadId, "archived");
  } else {
    await source.repos.updateThreadState(threadId, "idle");
    await reconcileThreadState(source, threadId);
  }
  return source.repos.getThread(threadId);
}

export interface CreateThreadInput {
  readonly partnerId?: string;
  readonly goalId?: string;
  readonly workspacePath?: string | null;
  readonly title?: string;
}

export async function createThreadRecord(
  paths: JinnPaths,
  repos: JinnRepositories,
  input: CreateThreadInput,
): Promise<ThreadRecord> {
  const id = newId("thr");
  let workspacePath: string | null = input.workspacePath ?? null;
  if (workspacePath === null && input.goalId) {
    const goals = await repos.listGoals();
    workspacePath = goals.find((goal) => goal.id === input.goalId)?.workspacePath ?? null;
  }
  const record: ThreadRecord = {
    id,
    title: input.title?.trim() || "新对话",
    partnerId: input.partnerId ?? "boss",
    goalId: input.goalId ?? null,
    workspacePath,
    workspacePaths: workspacePath ? [workspacePath] : [],
    piSessionPath: join(paths.sessionsDir, `${id}.jsonl`),
    state: "idle",
    pinned: false,
    updatedAt: new Date().toISOString(),
  };
  return repos.upsertThread(record);
}

function unlinkIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    // A file that is already gone or locked must not block deleting the rest of the thread.
  }
}

/** Files under `attachmentsDir` that the user turns of this session reference (blob, extracted text, metadata). */
function ownedAttachmentFiles(rawLines: readonly string[], attachmentsDir: string): Set<string> {
  const files = new Set<string>();
  for (const line of rawLines) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } };
      if (entry.type !== "message" || entry.message?.role !== "user") continue;
      const content = entry.message.content;
      const textParts: string[] = [];
      if (typeof content === "string") {
        textParts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "object" && part !== null && (part as { type?: string }).type === "text") {
            const text = (part as { text?: unknown }).text;
            if (typeof text === "string") textParts.push(text);
          }
        }
      }
      for (const text of textParts) {
        for (const att of extractEnvelopeAttachmentMetas(text)) {
          files.add(att.blobPath);
          files.add(att.extractedTextPath);
          files.add(join(attachmentsDir, `${att.id}.meta.json`));
        }
      }
    } catch {
      // Skip malformed JSONL line
    }
  }
  return files;
}

import { deleteSideChatFileForThread } from "./sideChatService";

/**
 * Deletes every file a thread owns on disk, each only after proving it lies inside the directory
 * that owns it: attachment blobs / extracted text / metadata, companion `.side.json`, then the Pi JSONL session file.
 * The SQLite row is removed by the caller.
 */
export function deleteThreadOwnedFiles(paths: JinnPaths, thread: ThreadRecord): void {
  deleteSideChatFileForThread(paths, thread);
  if (!thread.piSessionPath || !existsSync(thread.piSessionPath)) return;
  const attachmentsDir = canonicalizeToolPath(join(paths.blobsDir, "attachments"));
  const sessionsDir = canonicalizeToolPath(paths.sessionsDir);

  let candidateFiles: Set<string> = new Set();
  try {
    candidateFiles = ownedAttachmentFiles(readFileSync(thread.piSessionPath, "utf8").split("\n"), attachmentsDir);
  } catch {
    // Unreadable session file: there is nothing to collect from it, the file itself is still removed below.
  }
  for (const filePath of candidateFiles) {
    const canonical = canonicalizeToolPath(filePath);
    if (isPathInsideWorkspaces(canonical, [attachmentsDir]) && existsSync(canonical)) unlinkIfExists(canonical);
  }

  const canonicalSession = canonicalizeToolPath(thread.piSessionPath);
  if (isPathInsideWorkspaces(canonicalSession, [sessionsDir])) unlinkIfExists(canonicalSession);
}
