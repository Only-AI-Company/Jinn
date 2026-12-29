import {
  ACCOUNT_LOGIN_CURSOR_KEY,
  EXTENSION_ID,
  LAST_SYNC_CURSOR_KEY,
  parseRepoSlug,
  requireGitHubToken,
  type GitHubHostBridge,
  type GitHubRepoSlug,
} from "./config";
import { createGitHubClient, normalizeGitHubError, type FetchLike } from "./octokitClient";

export interface GitHubSyncOptions {
  /** Optional `owner/repo` to pull Issues/PRs from one repository directly. */
  readonly repo?: string;
  readonly maxResults?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchLike;
  readonly baseUrl?: string;
}

export interface GitHubSyncResult {
  readonly ingestedCount: number;
  readonly deduplicatedCount: number;
  readonly summary: string;
}

function clamp(text: string | null | undefined, maxChars = 600): string {
  const clean = (text ?? "").replace(/\r\n/gu, "\n").trim();
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1)}…`;
}

function defaultSinceIso(now = new Date()): string {
  return new Date(now.getTime() - 7 * 86_400_000).toISOString();
}

function subjectWebUrl(repoHtmlUrl: string, subjectUrl: string | null | undefined): string {
  if (!subjectUrl) return repoHtmlUrl;
  const issueMatch = /\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/u.exec(subjectUrl);
  if (issueMatch) return `https://github.com/${issueMatch[1]}/issues/${issueMatch[2]}`;
  const prMatch = /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/u.exec(subjectUrl);
  if (prMatch) return `https://github.com/${prMatch[1]}/pull/${prMatch[2]}`;
  const commitMatch = /\/repos\/([^/]+\/[^/]+)\/commits\/([a-f0-9]+)$/iu.exec(subjectUrl);
  if (commitMatch) return `https://github.com/${commitMatch[1]}/commit/${commitMatch[2]}`;
  return repoHtmlUrl;
}

/**
 * Standard, fail-closed GitHub Inbox sync (no silent fallback):
 * - Default: pulls GitHub official Notifications (`GET /notifications`), requiring standard
 *   GitHub OAuth scope `notifications`.
 * - Explicit `repo`: pulls updated Issues & PRs for that single repository.
 */
export async function syncGitHubIntoInbox(
  bridge: Pick<GitHubHostBridge, "oauth" | "secrets" | "cursors" | "inbox">,
  options: GitHubSyncOptions = {},
): Promise<GitHubSyncResult> {
  const token = await requireGitHubToken(bridge);
  const maxResults = Math.max(1, Math.min(50, Math.round(options.maxResults ?? 20)));
  const octokit = await createGitHubClient(token, {
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl,
    signal: options.signal,
  });

  if (options.repo?.trim()) {
    const slug = parseRepoSlug(options.repo);
    try {
      const counts = await syncRepoActivity(bridge, octokit, slug, maxResults);
      return {
        ingestedCount: counts.ingested,
        deduplicatedCount: counts.deduplicated,
        summary: `已同步 ${slug.fullName}：新增 ${counts.ingested} 条，去重跳过 ${counts.deduplicated} 条。`,
      };
    } catch (error) {
      throw normalizeGitHubError(error, `同步 ${slug.fullName}`);
    }
  }

  try {
    const me = await octokit.rest.users.getAuthenticated();
    if (me.data.login) {
      await bridge.cursors.set(EXTENSION_ID, ACCOUNT_LOGIN_CURSOR_KEY, me.data.login);
    }
  } catch {
    // Profile refresh is best-effort; notifications endpoint enforces its own scope check below.
  }

  try {
    const counts = await syncAccountNotifications(bridge, octokit, maxResults);
    await bridge.cursors.set(EXTENSION_ID, LAST_SYNC_CURSOR_KEY, new Date().toISOString());
    return {
      ingestedCount: counts.ingested,
      deduplicatedCount: counts.deduplicated,
      summary: `已同步 GitHub 通知：新增 ${counts.ingested} 条，去重跳过 ${counts.deduplicated} 条。`,
    };
  } catch (error) {
    const normalized = normalizeGitHubError(error, "同步 GitHub 通知");
    if (normalized.kind === "forbidden") {
      throw new Error(
        "当前 GitHub 授权缺少 `notifications` 权限（HTTP 403）。请前往「设置 → 插件 → GitHub」重新完成 GitHub OAuth 授权以授予 `repo notifications read:user`；本地数据未受影响。",
      );
    }
    throw normalized;
  }
}

async function syncAccountNotifications(
  bridge: Pick<GitHubHostBridge, "cursors" | "inbox">,
  octokit: Awaited<ReturnType<typeof createGitHubClient>>,
  maxResults: number,
): Promise<{ readonly ingested: number; readonly deduplicated: number }> {
  const cursorKey = "since:notifications";
  const cursor = await bridge.cursors.get(EXTENSION_ID, cursorKey);
  const since = cursor?.cursorValue?.trim() || defaultSinceIso();

  const res = await octokit.rest.activity.listNotificationsForAuthenticatedUser({
    all: false,
    since,
    per_page: maxResults,
  });

  let ingested = 0;
  let deduplicated = 0;
  let newestUpdatedAt = since;

  for (const item of res.data) {
    const updatedAt = item.updated_at;
    if (updatedAt && updatedAt > newestUpdatedAt) newestUpdatedAt = updatedAt;

    const repoFullName = item.repository.full_name;
    const repoUrl = item.repository.html_url || `https://github.com/${repoFullName}`;
    const targetUrl = subjectWebUrl(repoUrl, item.subject.url);
    const kind = item.subject.type || "Notification";
    const snapshotLines = [
      `[${kind}] ${repoFullName}`,
      `标题：${item.subject.title}`,
      `原因：${item.reason} · 更新于：${updatedAt}`,
      `链接：${targetUrl}`,
    ];

    const result = await bridge.inbox.ingest({
      sourceExtensionId: EXTENSION_ID,
      externalId: `github:notification:${item.id}:${updatedAt}`,
      title: `GitHub ${kind} · ${item.repository.name} · ${clamp(item.subject.title, 80)}`,
      parts: [
        { kind: "text", text: snapshotLines.join("\n") },
        { kind: "url", url: targetUrl, title: "在 GitHub 中查看" },
      ],
      snapshotText: snapshotLines.join("\n"),
    });
    if (result.deduplicated) deduplicated += 1;
    else ingested += 1;
  }

  await bridge.cursors.set(EXTENSION_ID, cursorKey, newestUpdatedAt);
  return { ingested, deduplicated };
}

async function syncRepoActivity(
  bridge: Pick<GitHubHostBridge, "cursors" | "inbox">,
  octokit: Awaited<ReturnType<typeof createGitHubClient>>,
  slug: GitHubRepoSlug,
  maxResults: number,
): Promise<{ readonly ingested: number; readonly deduplicated: number }> {
  const repoKey = slug.fullName.toLowerCase();
  const cursorKey = `since:repo:${repoKey}`;
  const cursor = await bridge.cursors.get(EXTENSION_ID, cursorKey);
  const since = cursor?.cursorValue?.trim() || defaultSinceIso();

  const res = await octokit.rest.issues.listForRepo({
    owner: slug.owner,
    repo: slug.repo,
    state: "all",
    sort: "updated",
    direction: "desc",
    since,
    per_page: maxResults,
  });

  let ingested = 0;
  let deduplicated = 0;
  let newestUpdatedAt = since;

  for (const item of res.data) {
    const isPr = Boolean(item.pull_request);
    const kindLabel = isPr ? "PR" : "Issue";
    const author = item.user?.login ?? "unknown";
    const updatedAt = item.updated_at || item.created_at;
    if (updatedAt && updatedAt > newestUpdatedAt) newestUpdatedAt = updatedAt;

    const bodyExcerpt = clamp(item.body, 900);
    const snapshotLines = [
      `[${kindLabel}] ${slug.fullName}#${item.number} (${item.state})`,
      `标题：${item.title}`,
      `作者：@${author} · 更新于：${updatedAt}`,
      `链接：${item.html_url}`,
      ...(bodyExcerpt ? ["", bodyExcerpt] : []),
    ];

    const result = await bridge.inbox.ingest({
      sourceExtensionId: EXTENSION_ID,
      externalId: `github:${repoKey}:${isPr ? "pr" : "issue"}:${item.number}:${updatedAt}`,
      title: `GitHub ${kindLabel} · ${slug.repo}#${item.number} ${clamp(item.title, 80)}`,
      parts: [
        { kind: "text", text: snapshotLines.join("\n") },
        { kind: "url", url: item.html_url, title: `${slug.fullName}#${item.number}` },
      ],
      snapshotText: snapshotLines.join("\n"),
    });
    if (result.deduplicated) deduplicated += 1;
    else ingested += 1;
  }

  await bridge.cursors.set(EXTENSION_ID, cursorKey, newestUpdatedAt);
  return { ingested, deduplicated };
}
