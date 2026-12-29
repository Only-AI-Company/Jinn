import type { Client } from "@libsql/client";
import type { PartnerConfig } from "@shared/domain";
import { LightAppRegistry } from "../apps/lightAppRegistry";
import { redactLikelySecrets } from "../storage/redaction";
import type { MemoryIndexRecord } from "./memorySearchIndex";
import { collectCrossSourceActivity } from "./crossSourceActivity";
import { extractThreadTranscriptWithSegments, fileMtimeMs } from "./sessionTranscriptExtractor";
export { extractSessionTranscriptText } from "./sessionTranscriptExtractor";

const MAX_INBOX_RECORDS = 300;
const MAX_ARTIFACT_RECORDS = 200;
const MAX_THREAD_RECORDS = 200;
const MAX_ARCHIVED_TRANSCRIPT_THREADS = 100;
const MAX_TRANSCRIPT_THREADS = 100;
const MAX_TASK_RECORDS = 200;
const MAX_GOAL_RECORDS = 200;
const MAX_RHYTHM_RECORDS = 200;
const MAX_PARTNER_RECORDS = 100;
const MAX_ASSET_RECORDS = 200;
const MAX_LIGHT_APP_RECORDS = 100;

export interface CrossSourceAssetLike {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly locator?: string;
  readonly content?: string;
  readonly aliases?: readonly string[];
  readonly tags?: readonly string[];
  readonly updatedAt?: string;
}

export interface CrossSourceExtras {
  readonly listPartners?: () => readonly Pick<
    PartnerConfig,
    "id" | "name" | "role" | "runtime" | "description" | "capabilities" | "defaultCwd" | "enabled"
  >[];
  readonly listAssets?: () => Promise<readonly CrossSourceAssetLike[]>;
}

function toTimestampMs(iso: unknown): number {
  const parsed = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? Math.floor(parsed) : 0;
}

export function parseGoalWorkingState(json: unknown): readonly string[] {
  let parsed: unknown = json;
  if (typeof json === "string") {
    if (!json.trim()) return [];
    try {
      parsed = JSON.parse(json) as unknown;
    } catch {
      return [];
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  const lines: string[] = [];
  const laneGroups = [
    { label: "active", statuses: new Set(["active"]) },
    { label: "waiting", statuses: new Set(["waiting", "waiting_owner", "waiting_external"]) },
    { label: "deferred", statuses: new Set(["deferred"]) },
    { label: "falsified", statuses: new Set(["falsified"]) },
  ] as const;
  const laneValues = Array.isArray(record.lanes) ? record.lanes : [];
  for (const value of laneValues.slice(0, 40)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    const status = typeof item.status === "string" ? item.status : "";
    const group = laneGroups.find((candidate) => candidate.statuses.has(status));
    if (!group) continue;
    const fields = ["id", "title", "status", "hypothesis", "nextCommit", "falsifiedReason"]
      .map((key) => {
        const field = item[key];
        return typeof field === "string" && field.trim() ? `${key}：${field.trim().slice(0, 220)}` : "";
      })
      .filter(Boolean);
    if (fields.length) lines.push(`工作泳道 [${group.label}] ${fields.join("；")}`);
  }
  if (Array.isArray(record.blockers)) {
    for (const blocker of record.blockers.slice(0, 12)) {
      if (typeof blocker !== "object" || blocker === null || Array.isArray(blocker)) continue;
      const item = blocker as Record<string, unknown>;
      const fields = ["summary", "ownerAction", "severity"]
        .map((key) => {
          const field = item[key];
          return typeof field === "string" && field.trim() ? `${key}：${field.trim().slice(0, 220)}` : "";
        })
        .filter(Boolean);
      if (fields.length) lines.push(`阻塞：${fields.join("；")}`);
    }
  }
  if (typeof record.lastRunOutcome === "object" && record.lastRunOutcome !== null && !Array.isArray(record.lastRunOutcome)) {
    const outcome = record.lastRunOutcome as Record<string, unknown>;
    const fields = ["verdict", "summary"]
      .map((key) => {
        const field = outcome[key];
        return typeof field === "string" && field.trim() ? `${key}：${field.trim().slice(0, 260)}` : "";
      })
      .filter(Boolean);
    if (fields.length) lines.push(`最近运行结果：${fields.join("；")}`);
  }
  const bounded: string[] = [];
  let used = 0;
  for (const line of lines.slice(0, 40)) {
    const extra = line.length + (bounded.length ? 1 : 0);
    if (used + extra > 12_000) break;
    bounded.push(line);
    used += extra;
  }
  return bounded;
}

function parseGoalAssets(assetsJson: unknown): readonly string[] {
  if (typeof assetsJson !== "string" || !assetsJson.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(assetsJson);
    if (!Array.isArray(parsed)) return [];
    const lines: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "object" || item === null) continue;
      const asset = item as Record<string, unknown>;
      const label = typeof asset.label === "string" ? asset.label.trim() : "";
      const kind = typeof asset.kind === "string" ? asset.kind.trim() : "";
      const target = typeof asset.target === "string" ? asset.target.trim() : "";
      if (!label && !target) continue;
      lines.push(kind ? `[${kind}] ${label || target} ${target}`.trim() : `${label} ${target}`.trim());
    }
    return lines;
  } catch {
    return [];
  }
}

/**
 * Reads bounded, read-only snapshots of Inbox items, Artifacts, Threads (with recent JSONL
 * conversation transcripts), Tasks, Goals (with assets), and Light Apps so `memory-index.sqlite`
 * provides unified cross-source full-text search without adding any FTS tables to `jinn-v2.sqlite`.
 */
export async function collectCrossSourceRecords(
  db: Client,
  appsDir?: string,
  extras?: CrossSourceExtras,
): Promise<readonly MemoryIndexRecord[]> {
  const records: MemoryIndexRecord[] = [];
  const activity = await collectCrossSourceActivity(db);

  try {
    const inboxRows = await db.execute({
      sql: `SELECT id, title, snapshot_text, status, updated_at
            FROM inbox_items
            ORDER BY updated_at DESC
            LIMIT ?`,
      args: [MAX_INBOX_RECORDS],
    });
    for (const row of inboxRows.rows) {
      const id = String(row.id);
      const title = String(row.title ?? "").trim() || id;
      const body = [title, row.snapshot_text ? String(row.snapshot_text) : ""].filter(Boolean).join("\n");
      records.push({
        path: `inbox:${id}`,
        ref: `inbox:${id}`,
        kind: "inbox",
        title,
        body,
        mtimeMs: toTimestampMs(row.updated_at),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Table absent in minimal test DBs: skip gracefully.
  }

  try {
    const artifactRows = await db.execute({
      sql: `SELECT id, title, kind, summary, location, created_at
            FROM artifacts
            ORDER BY created_at DESC
            LIMIT ?`,
      args: [MAX_ARTIFACT_RECORDS],
    });
    for (const row of artifactRows.rows) {
      const id = String(row.id);
      const title = String(row.title ?? "").trim() || id;
      const location = row.location ? String(row.location).trim() : "";
      const body = [title, row.summary ? String(row.summary) : "", location]
        .filter(Boolean)
        .join("\n");
      records.push({
        path: `artifact:${id}`,
        ref: `artifact:${id}`,
        kind: "artifact",
        title,
        body,
        ...(location ? { location } : {}),
        mtimeMs: toTimestampMs(row.created_at),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Skip gracefully when absent.
  }

  try {
    const activeThreadRows = await db.execute({
      sql: `SELECT id, title, workspace_path, pi_session_path, state, updated_at
            FROM threads
            WHERE state != 'archived'
            ORDER BY updated_at DESC
            LIMIT ?`,
      args: [MAX_THREAD_RECORDS],
    });
    const archivedThreadRows = await db.execute({
      sql: `SELECT id, title, workspace_path, pi_session_path, state, updated_at
            FROM threads
            WHERE state = 'archived'
            ORDER BY updated_at DESC
            LIMIT ?`,
      args: [MAX_ARCHIVED_TRANSCRIPT_THREADS],
    });
    let transcriptsExtracted = 0;

    for (const row of activeThreadRows.rows) {
      const id = String(row.id);
      const title = String(row.title ?? "").trim() || id;
      const workspacePath = row.workspace_path ? String(row.workspace_path).trim() : "";
      const sessionPath = row.pi_session_path ? String(row.pi_session_path).trim() : "";
      const canReadTranscript = transcriptsExtracted < MAX_TRANSCRIPT_THREADS;
      const transcriptResult = canReadTranscript
        ? extractThreadTranscriptWithSegments({
            activeSessionPath: sessionPath,
            archivedSegmentPaths: activity.threadSegments.get(id),
          })
        : { text: "", latestMtimeMs: 0 };
      if (transcriptResult.text) transcriptsExtracted += 1;
      const threadBucket = activity.threadActivity.get(id);
      const body = [title, workspacePath, ...(threadBucket?.lines ?? []), transcriptResult.text].filter(Boolean).join("\n");
      records.push({
        path: `thread:${id}`,
        ref: `thread:${id}`,
        kind: "thread",
        title,
        body,
        ...(workspacePath ? { location: workspacePath } : {}),
        mtimeMs: Math.max(toTimestampMs(row.updated_at), transcriptResult.latestMtimeMs, threadBucket?.latestMs ?? 0),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }

    // Recent archived conversations are indexed when they carry an actual JSONL transcript on disk,
    // enabling "what did we decide last week" recall while dropping empty/archived metadata-only rows.
    for (const row of archivedThreadRows.rows) {
      if (transcriptsExtracted >= MAX_TRANSCRIPT_THREADS) break;
      const sessionPath = row.pi_session_path ? String(row.pi_session_path).trim() : "";
      const id = String(row.id);
      const transcriptResult = extractThreadTranscriptWithSegments({
        activeSessionPath: sessionPath,
        archivedSegmentPaths: activity.threadSegments.get(id),
      });
      const threadBucket = activity.threadActivity.get(id);
      if (!transcriptResult.text && !(threadBucket?.lines.length)) continue;
      if (transcriptResult.text) transcriptsExtracted += 1;
      const rawTitle = String(row.title ?? "").trim() || id;
      const title = `${rawTitle}（已归档）`;
      const workspacePath = row.workspace_path ? String(row.workspace_path).trim() : "";
      const body = [rawTitle, workspacePath, ...(threadBucket?.lines ?? []), transcriptResult.text].filter(Boolean).join("\n");
      records.push({
        path: `thread:${id}`,
        ref: `thread:${id}`,
        kind: "thread",
        title,
        body,
        ...(workspacePath ? { location: workspacePath } : {}),
        mtimeMs: Math.max(toTimestampMs(row.updated_at), transcriptResult.latestMtimeMs, threadBucket?.latestMs ?? 0),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Skip gracefully when absent.
  }

  try {
    const taskRows = await db.execute({
      sql: `SELECT id, title, description, progress_summary, next_action, blocked_reason, status, goal_id, updated_at
            FROM tasks
            ORDER BY updated_at DESC
            LIMIT ?`,
      args: [MAX_TASK_RECORDS],
    });
    for (const row of taskRows.rows) {
      const id = String(row.id);
      const rawTitle = String(row.title ?? "").trim() || id;
      const title = rawTitle.startsWith("任务：") ? rawTitle : `任务：${rawTitle}`;
      const status = row.status ? String(row.status).trim() : "";
      const goalId = row.goal_id ? String(row.goal_id).trim() : "";
      const body = [
        rawTitle,
        status ? `状态：${status}` : "",
        row.description ? String(row.description) : "",
        row.progress_summary ? `进度：${String(row.progress_summary)}` : "",
        row.next_action ? `下一步：${String(row.next_action)}` : "",
        row.blocked_reason ? `阻塞：${String(row.blocked_reason)}` : "",
        goalId ? `目标：goal:${goalId}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      records.push({
        path: `task:${id}`,
        ref: `task:${id}`,
        kind: "task",
        title,
        body,
        mtimeMs: toTimestampMs(row.updated_at),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Skip gracefully when absent.
  }

  try {
    let goalRows;
    try {
      goalRows = await db.execute({
        sql: `SELECT id, title, objective, success_criteria, boundaries, stage, status, workspace_path, assets_json, working_state_json, updated_at
              FROM goals WHERE status != 'archived' ORDER BY updated_at DESC LIMIT ?`,
        args: [MAX_GOAL_RECORDS],
      });
    } catch (error) {
      if (!(error instanceof Error) || !/working_state_json/iu.test(error.message)) throw error;
      goalRows = await db.execute({
        sql: `SELECT id, title, objective, success_criteria, boundaries, stage, status, workspace_path, assets_json, updated_at
              FROM goals WHERE status != 'archived' ORDER BY updated_at DESC LIMIT ?`,
        args: [MAX_GOAL_RECORDS],
      });
    }
    for (const row of goalRows.rows) {
      const id = String(row.id);
      const rawTitle = String(row.title ?? "").trim() || id;
      const title = rawTitle.startsWith("目标：") ? rawTitle : `目标：${rawTitle}`;
      const workspacePath = row.workspace_path ? String(row.workspace_path).trim() : "";
      const assetLines = parseGoalAssets(row.assets_json);
      const goalBucket = activity.goalActivity.get(id);
      const body = [
        rawTitle,
        row.status ? `状态：${String(row.status)}` : "",
        row.stage ? `阶段：${String(row.stage)}` : "",
        row.objective ? String(row.objective) : "",
        row.success_criteria ? `完成标准：${String(row.success_criteria)}` : "",
        row.boundaries ? `边界：${String(row.boundaries)}` : "",
        workspacePath,
        ...assetLines,
        ...parseGoalWorkingState(row.working_state_json),
        ...(goalBucket?.lines ?? []),
      ]
        .filter(Boolean)
        .join("\n");
      records.push({
        path: `goal:${id}`,
        ref: `goal:${id}`,
        kind: "goal",
        title,
        body,
        ...(workspacePath ? { location: workspacePath } : {}),
        mtimeMs: Math.max(toTimestampMs(row.updated_at), goalBucket?.latestMs ?? 0),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Skip gracefully when absent.
  }

  try {
    const rhythmRows = await db.execute({
      sql: `SELECT id, title, prompt, cron_expr, timezone, goal_id, partner_id, enabled, last_status, last_run_at
            FROM rhythms
            WHERE action_json IS NULL
            ORDER BY enabled DESC, id ASC
            LIMIT ?`,
      args: [MAX_RHYTHM_RECORDS],
    });
    for (const row of rhythmRows.rows) {
      const id = String(row.id);
      const rawTitle = String(row.title ?? "").trim() || id;
      const title = rawTitle.startsWith("定时任务：") ? rawTitle : `定时任务：${rawTitle}`;
      const cronExpr = row.cron_expr ? String(row.cron_expr).trim() : "";
      const timezone = row.timezone ? String(row.timezone).trim() : "";
      const goalId = row.goal_id ? String(row.goal_id).trim() : "";
      const partnerId = row.partner_id ? String(row.partner_id).trim() : "";
      const enabled = Number(row.enabled ?? 0) === 1;
      const rhythmBucket = activity.rhythmActivity.get(id);
      const body = [
        rawTitle,
        cronExpr ? `周期：${cronExpr}${timezone ? ` (${timezone})` : ""}` : "",
        `状态：${enabled ? "已启用" : "已停用"}`,
        partnerId ? `伙伴：partner:${partnerId}` : "",
        goalId ? `目标：goal:${goalId}` : "",
        row.prompt ? String(row.prompt) : "",
        ...(rhythmBucket?.lines ?? []),
      ]
        .filter(Boolean)
        .join("\n");
      records.push({
        path: `rhythm:${id}`,
        ref: `rhythm:${id}`,
        kind: "rhythm",
        title,
        body,
        mtimeMs: Math.max(toTimestampMs(row.last_run_at), rhythmBucket?.latestMs ?? 0),
        sizeBytes: Buffer.byteLength(body, "utf8"),
      });
    }
  } catch {
    // Skip gracefully when absent.
  }

  if (extras?.listPartners) {
    try {
      const partners = extras.listPartners().slice(0, MAX_PARTNER_RECORDS);
      for (const partner of partners) {
        const name = partner.name.trim() || partner.id;
        const capabilities = (partner.capabilities ?? []).filter(Boolean).join("、");
        const body = [
          partner.id,
          name,
          `角色：${partner.role} · 驱动：${partner.runtime} · ${partner.enabled ? "已启用" : "已停用"}`,
          capabilities ? `专长：${capabilities}` : "",
          partner.description,
          partner.defaultCwd ? `默认目录：${partner.defaultCwd}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        records.push({
          path: `partner:${partner.id}`,
          ref: `partner:${partner.id}`,
          kind: "partner",
          title: name,
          body,
          ...(partner.defaultCwd ? { location: partner.defaultCwd } : {}),
          mtimeMs: 0,
          sizeBytes: Buffer.byteLength(body, "utf8"),
        });
      }
    } catch {
      // Skip gracefully when partner listing is unavailable.
    }
  }

  if (extras?.listAssets) {
    try {
      const assets = (await extras.listAssets()).slice(0, MAX_ASSET_RECORDS);
      for (const asset of assets) {
        const name = asset.name.trim() || asset.id;
        const aliases = (asset.aliases ?? []).filter(Boolean).join("、");
        const tags = (asset.tags ?? []).filter(Boolean).join("、");
        const body = [
          name,
          `类型：${asset.type}`,
          asset.locator ? `位置：${asset.locator}` : "",
          aliases ? `别名：${aliases}` : "",
          tags ? `标签：${tags}` : "",
          asset.content,
        ]
          .filter(Boolean)
          .join("\n");
        records.push({
          path: `asset:${asset.id}`,
          ref: `asset:${asset.id}`,
          kind: "asset",
          title: name,
          body,
          ...(asset.locator ? { location: asset.locator } : {}),
          mtimeMs: toTimestampMs(asset.updatedAt),
          sizeBytes: Buffer.byteLength(body, "utf8"),
        });
      }
    } catch {
      // Skip gracefully when asset store is unavailable.
    }
  }

  if (appsDir) {
    try {
      const entries = new LightAppRegistry(appsDir).list().slice(0, MAX_LIGHT_APP_RECORDS);
      for (const app of entries) {
        if (!app.manifest) continue;
        const body = [app.id, app.name, app.description, app.kind, app.dirPath].filter(Boolean).join("\n");
        const mtimeMs = Math.max(fileMtimeMs(`${app.dirPath}/app.json`), fileMtimeMs(app.dirPath));
        records.push({
          path: `app:${app.id}`,
          ref: `app:${app.id}`,
          kind: "app",
          title: app.name,
          body,
          ...(app.dirPath ? { location: app.dirPath } : {}),
          mtimeMs,
          sizeBytes: Buffer.byteLength(body, "utf8"),
        });
      }
    } catch {
      // Skip gracefully when apps directory is unavailable.
    }
  }

  return records.map((record) => {
    const title = redactLikelySecrets(record.title);
    const body = redactLikelySecrets(record.body);
    return title === record.title && body === record.body
      ? record
      : { ...record, title, body, sizeBytes: Buffer.byteLength(body, "utf8") };
  });
}
