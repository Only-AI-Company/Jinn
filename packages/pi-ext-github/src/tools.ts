import { defineTool, type AgentToolResult, type ExtensionAPI, type ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getToolHostBridge,
  headOf,
  TOOL_TEXT_BUDGET_BYTES,
  utf8Bytes,
  wrapUntrustedExternalData,
} from "@jinn/host-sdk";
import {
  EXTENSION_ID,
  getConnectedGitHubAccount,
  LAST_SYNC_CURSOR_KEY,
  parseRepoSlug,
  requireGitHubToken,
  type GitHubHostBridge,
} from "./config";
import { pushBranch } from "./gitPush";
import { syncGitHubIntoInbox } from "./inboxSync";
import { createGitHubClient, normalizeGitHubError, type FetchLike } from "./octokitClient";

export const GITHUB_NAMESPACE: ToolNamespace = {
  name: "github",
  aliases: ["代码仓", "仓库", "issue", "issues", "pr", "pull request", "actions", "ci", "代码评审"],
  description: "GitHub 仓库、Issue、PR、评审评语、Actions、收件箱同步与分支推送",
};

const GITHUB_LOADOUT = { exposure: "deferred" as const, namespace: GITHUB_NAMESPACE };
const NO_HOST = "GitHub extension requires Jinn desktop host.";
const SAFE_TOOL_BYTES = TOOL_TEXT_BUDGET_BYTES - 1024;

const repoParam = Type.String({
  minLength: 3,
  description: "Target repository in `owner/repo` format (use `github_repos_list` if unsure).",
});

function ok(text: string, details: Record<string, unknown> = { ok: true }): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text }], details };
}

function fail(message: string): AgentToolResult<Record<string, unknown>> {
  return { content: [{ type: "text", text: message }], details: { ok: false } };
}

async function boundedUntrusted(
  bridge: Pick<GitHubHostBridge, "blobs">,
  source: string,
  label: string,
  payload: unknown,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  let body = raw;
  let spilledPath: string | null = null;
  if (utf8Bytes(raw) > SAFE_TOOL_BYTES) {
    const spilled = await bridge.blobs.save(label, new TextEncoder().encode(raw), ".txt");
    spilledPath = spilled.blobPath;
    const preview = headOf(raw, SAFE_TOOL_BYTES - 400);
    body = `${preview}\n\n[已截断：完整内容（${spilled.totalBytes} bytes）已保存至 ${spilled.blobPath}，可按需用 read 分段读取]`;
  }
  return ok(wrapUntrustedExternalData(source, body), {
    ok: true,
    ...(spilledPath ? { spilledPath } : {}),
  });
}

function labelNamesOf(labels: readonly unknown[] | undefined): readonly string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  for (const raw of labels) {
    if (typeof raw === "string" && raw.trim()) out.push(raw.trim());
    else if (raw && typeof raw === "object" && typeof (raw as { name?: unknown }).name === "string") {
      const name = (raw as { name: string }).name.trim();
      if (name) out.push(name);
    }
  }
  return out;
}

export interface GitHubToolsOptions {
  readonly fetchImpl?: FetchLike;
  readonly baseUrl?: string;
}

/** Registers per-session Redline 2 risk classifiers for every outward GitHub mutation. */
export function registerGitHubRiskClassifiers(
  bridge: Pick<GitHubHostBridge, "safety">,
  sessionId: string,
): void {
  const outwardTools: readonly [string, string][] = [
    ["github_issue_create", "GitHub 创建 Issue"],
    ["github_issue_update", "GitHub 更新 Issue / 发表评论"],
    ["github_pr_create", "GitHub 创建 Pull Request"],
    ["github_pr_comment", "GitHub 发表 PR 评语"],
    ["github_pr_merge", "GitHub 合并 Pull Request"],
    ["github_push_branch", "GitHub 推送分支到远端"],
  ];
  for (const [toolName, label] of outwardTools) {
    bridge.safety.registerRiskClassifier(sessionId, toolName, (input) => {
      const repo = typeof input.repo === "string" && input.repo.trim() ? input.repo.trim() : "GitHub 仓库";
      const num =
        typeof input.issueNumber === "number"
          ? `#${input.issueNumber}`
          : typeof input.pullNumber === "number"
            ? `#${input.pullNumber}`
            : typeof input.branch === "string" && input.branch.trim()
              ? input.branch.trim()
              : typeof input.title === "string" && input.title.trim()
                ? input.title.trim().slice(0, 48)
                : "";
      return {
        irreversibleOutward: true,
        labelHint: label,
        targetLabel: num ? `${repo} ${num}` : repo,
      };
    });
  }
}

export function registerGitHubTools(pi: ExtensionAPI, options: GitHubToolsOptions = {}): void {
  const getClient = async (bridge: GitHubHostBridge, signal?: AbortSignal) => {
    const token = await requireGitHubToken(bridge);
    const octokit = await createGitHubClient(token, {
      fetchImpl: options.fetchImpl,
      baseUrl: options.baseUrl,
      signal,
    });
    return { octokit, token };
  };

  const getClientAndRepo = async (bridge: GitHubHostBridge, rawRepo: string, signal?: AbortSignal) => {
    const slug = parseRepoSlug(rawRepo);
    const { octokit, token } = await getClient(bridge, signal);
    return { octokit, slug, token };
  };

  pi.registerTool(
    defineTool({
      name: "github_status",
      ...GITHUB_LOADOUT,
      label: "GitHub · 连接状态",
      description: "Inspect GitHub connection status, authenticated login, and last Inbox sync time.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        const [account, lastSync] = await Promise.all([
          getConnectedGitHubAccount(bridge),
          bridge.cursors.get(EXTENSION_ID, LAST_SYNC_CURSOR_KEY),
        ]);
        return ok(
          JSON.stringify(
            {
              connected: account.connected,
              login: account.login,
              scope: account.scope,
              lastSyncAt: lastSync?.cursorValue?.trim() || null,
            },
            null,
            2,
          ),
        );
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_repos_list",
      ...GITHUB_LOADOUT,
      label: "GitHub · 列出仓库",
      description:
        "List GitHub repositories accessible to the connected account, sorted by most recently updated.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        visibility: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("public"), Type.Literal("private")])),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit } = await getClient(bridge, signal);
          const res = await octokit.rest.repos.listForAuthenticatedUser({
            sort: "updated",
            direction: "desc",
            per_page: params.limit ?? 20,
            ...(params.visibility ? { visibility: params.visibility } : {}),
          });
          const repos = res.data.map((r) => ({
            fullName: r.full_name,
            private: r.private,
            defaultBranch: r.default_branch,
            openIssues: r.open_issues_count,
            updatedAt: r.updated_at,
            description: r.description ?? "",
            url: r.html_url,
          }));
          return boundedUntrusted(bridge, "github:repos", "github-repos", {
            count: repos.length,
            repos,
          });
        } catch (error) {
          return fail(normalizeGitHubError(error, "列出 GitHub 仓库").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_sync_inbox",
      ...GITHUB_LOADOUT,
      label: "GitHub · 同步收件箱",
      description:
        "Incrementally sync GitHub notifications (or one repo's Issues/PRs) into Jinn's Inbox with deduplication.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: true },
      parameters: Type.Object({
        repo: Type.Optional(Type.String({ description: "Optional `owner/repo` to sync instead of account notifications" })),
        maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const res = await syncGitHubIntoInbox(bridge, {
            repo: params.repo,
            maxResults: params.maxResults,
            signal,
            fetchImpl: options.fetchImpl,
            baseUrl: options.baseUrl,
          });
          return ok(JSON.stringify(res, null, 2));
        } catch (error) {
          return fail(normalizeGitHubError(error, "GitHub 收件箱同步").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_issues_list",
      ...GITHUB_LOADOUT,
      label: "GitHub · 列出 Issues",
      description:
        "List Issues (excluding PRs) in a GitHub repository. Supports state, label, and updated-since filters.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        repo: repoParam,
        state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")])),
        labels: Type.Optional(Type.Array(Type.String(), { description: "Filter by label names" })),
        since: Type.Optional(Type.String({ description: "ISO 8601 timestamp to filter issues updated at or after this time" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const limit = params.limit ?? 20;
          const res = await octokit.rest.issues.listForRepo({
            owner: slug.owner,
            repo: slug.repo,
            state: params.state ?? "open",
            sort: "updated",
            direction: "desc",
            per_page: Math.min(100, limit * 2),
            ...(params.labels && params.labels.length > 0 ? { labels: params.labels.join(",") } : {}),
            ...(params.since?.trim() ? { since: params.since.trim() } : {}),
          });
          const issues = res.data
            .filter((item) => !item.pull_request)
            .slice(0, limit)
            .map((item) => ({
              number: item.number,
              title: item.title,
              state: item.state,
              author: item.user?.login ?? "unknown",
              labels: labelNamesOf(item.labels),
              assignees: (item.assignees ?? []).map((a) => a.login),
              comments: item.comments,
              updatedAt: item.updated_at,
              url: item.html_url,
            }));
          return boundedUntrusted(bridge, `github:${slug.fullName}:issues`, `github-issues-${slug.repo}`, {
            repo: slug.fullName,
            count: issues.length,
            issues,
          });
        } catch (error) {
          return fail(normalizeGitHubError(error, "列出 GitHub Issues").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_issue_read",
      ...GITHUB_LOADOUT,
      label: "GitHub · 读取 Issue 详情",
      description:
        "Read one GitHub Issue's full body, metadata, labels, and recent comments. Large threads spill to a local blob file.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        repo: repoParam,
        issueNumber: Type.Integer({ minimum: 1, description: "Issue number" }),
        maxComments: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const maxComments = params.maxComments ?? 20;
          const [issueRes, commentsRes] = await Promise.all([
            octokit.rest.issues.get({ owner: slug.owner, repo: slug.repo, issue_number: params.issueNumber }),
            maxComments > 0
              ? octokit.rest.issues.listComments({
                  owner: slug.owner,
                  repo: slug.repo,
                  issue_number: params.issueNumber,
                  per_page: maxComments,
                })
              : Promise.resolve({ data: [] as const }),
          ]);
          const issue = issueRes.data;
          return boundedUntrusted(
            bridge,
            `github:${slug.fullName}:issue:${issue.number}`,
            `github-issue-${slug.repo}-${issue.number}`,
            {
              repo: slug.fullName,
              number: issue.number,
              title: issue.title,
              state: issue.state,
              author: issue.user?.login ?? "unknown",
              labels: labelNamesOf(issue.labels),
              assignees: (issue.assignees ?? []).map((a) => a.login),
              createdAt: issue.created_at,
              updatedAt: issue.updated_at,
              url: issue.html_url,
              body: issue.body ?? "",
              comments: commentsRes.data.map((c) => ({
                id: c.id,
                author: c.user?.login ?? "unknown",
                createdAt: c.created_at,
                updatedAt: c.updated_at,
                body: c.body ?? "",
              })),
            },
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, `读取 Issue #${params.issueNumber}`).message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_issue_create",
      ...GITHUB_LOADOUT,
      label: "GitHub · 创建 Issue",
      description:
        "Create a new Issue in a GitHub repository. Supports title, Markdown body, labels, and assignees; requires approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        title: Type.String({ minLength: 1, maxLength: 256, description: "Issue title" }),
        body: Type.String({ description: "Markdown issue body" }),
        labels: Type.Optional(Type.Array(Type.String(), { description: "Optional labels" })),
        assignees: Type.Optional(Type.Array(Type.String(), { description: "Optional GitHub logins to assign" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const res = await octokit.rest.issues.create({
            owner: slug.owner,
            repo: slug.repo,
            title: params.title.trim(),
            body: params.body,
            ...(params.labels && params.labels.length > 0 ? { labels: params.labels } : {}),
            ...(params.assignees && params.assignees.length > 0 ? { assignees: params.assignees } : {}),
          });
          return ok(
            JSON.stringify(
              {
                ok: true,
                repo: slug.fullName,
                number: res.data.number,
                title: res.data.title,
                state: res.data.state,
                url: res.data.html_url,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, "创建 GitHub Issue").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_issue_update",
      ...GITHUB_LOADOUT,
      label: "GitHub · 更新或评论 Issue",
      description:
        "Update a GitHub Issue's title, state, or labels, and/or post a comment. Requires explicit user approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        issueNumber: Type.Integer({ minimum: 1 }),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed")])),
        labels: Type.Optional(Type.Array(Type.String(), { description: "Replaces the full label list when provided" })),
        comment: Type.Optional(Type.String({ description: "Optional Markdown comment to append" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        if (!params.title && !params.state && !params.labels && !params.comment?.trim()) {
          return fail("至少需要提供 title、state、labels 或 comment 之一；未修改远端 Issue。");
        }
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          let updatedUrl = "";
          let currentState: string | undefined;
          if (params.title !== undefined || params.state !== undefined || params.labels !== undefined) {
            const res = await octokit.rest.issues.update({
              owner: slug.owner,
              repo: slug.repo,
              issue_number: params.issueNumber,
              ...(params.title !== undefined ? { title: params.title.trim() } : {}),
              ...(params.state !== undefined ? { state: params.state } : {}),
              ...(params.labels !== undefined ? { labels: params.labels } : {}),
            });
            updatedUrl = res.data.html_url;
            currentState = res.data.state;
          }
          let commentUrl: string | null = null;
          if (params.comment?.trim()) {
            const cRes = await octokit.rest.issues.createComment({
              owner: slug.owner,
              repo: slug.repo,
              issue_number: params.issueNumber,
              body: params.comment.trim(),
            });
            commentUrl = cRes.data.html_url;
            if (!updatedUrl) updatedUrl = cRes.data.html_url;
          }
          return ok(
            JSON.stringify(
              {
                ok: true,
                repo: slug.fullName,
                issueNumber: params.issueNumber,
                ...(currentState ? { state: currentState } : {}),
                ...(commentUrl ? { commentUrl } : {}),
                url: updatedUrl,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, `更新 Issue #${params.issueNumber}`).message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_prs_list",
      ...GITHUB_LOADOUT,
      label: "GitHub · 列出 Pull Requests",
      description:
        "List Pull Requests in a GitHub repository with optional state, base branch, or head branch filter.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        repo: repoParam,
        state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")])),
        base: Type.Optional(Type.String({ description: "Filter by base branch name" })),
        head: Type.Optional(Type.String({ description: "Filter by head user:ref-name" })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const res = await octokit.rest.pulls.list({
            owner: slug.owner,
            repo: slug.repo,
            state: params.state ?? "open",
            sort: "updated",
            direction: "desc",
            per_page: params.limit ?? 20,
            ...(params.base?.trim() ? { base: params.base.trim() } : {}),
            ...(params.head?.trim() ? { head: params.head.trim() } : {}),
          });
          const prs = res.data.map((pr) => ({
            number: pr.number,
            title: pr.title,
            state: pr.state,
            draft: Boolean(pr.draft),
            author: pr.user?.login ?? "unknown",
            head: pr.head.ref,
            base: pr.base.ref,
            labels: labelNamesOf(pr.labels),
            updatedAt: pr.updated_at,
            url: pr.html_url,
          }));
          return boundedUntrusted(bridge, `github:${slug.fullName}:prs`, `github-prs-${slug.repo}`, {
            repo: slug.fullName,
            count: prs.length,
            pullRequests: prs,
          });
        } catch (error) {
          return fail(normalizeGitHubError(error, "列出 GitHub PR").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_pr_read",
      ...GITHUB_LOADOUT,
      label: "GitHub · 读取 PR 详情与评语",
      description:
        "Read a Pull Request's metadata, changed files, comments, and CI checks. Oversized payloads spill to a local blob file.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        repo: repoParam,
        pullNumber: Type.Integer({ minimum: 1 }),
        includePatches: Type.Optional(Type.Boolean({ description: "Include file diff patches (default: false)" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const [prRes, filesRes, reviewCommentsRes, issueCommentsRes] = await Promise.all([
            octokit.rest.pulls.get({ owner: slug.owner, repo: slug.repo, pull_number: params.pullNumber }),
            octokit.rest.pulls.listFiles({ owner: slug.owner, repo: slug.repo, pull_number: params.pullNumber, per_page: 50 }),
            octokit.rest.pulls.listReviewComments({ owner: slug.owner, repo: slug.repo, pull_number: params.pullNumber, per_page: 50 }),
            octokit.rest.issues.listComments({ owner: slug.owner, repo: slug.repo, issue_number: params.pullNumber, per_page: 30 }),
          ]);
          const pr = prRes.data;
          let checks: readonly { readonly name: string; readonly status: string; readonly conclusion: string | null }[] = [];
          try {
            const checkRes = await octokit.rest.checks.listForRef({
              owner: slug.owner,
              repo: slug.repo,
              ref: pr.head.sha,
              per_page: 30,
            });
            checks = checkRes.data.check_runs.map((c) => ({
              name: c.name,
              status: c.status,
              conclusion: c.conclusion,
            }));
          } catch {
            // Checks permission is optional.
          }

          return boundedUntrusted(
            bridge,
            `github:${slug.fullName}:pr:${pr.number}`,
            `github-pr-${slug.repo}-${pr.number}`,
            {
              repo: slug.fullName,
              number: pr.number,
              title: pr.title,
              state: pr.state,
              draft: Boolean(pr.draft),
              merged: Boolean(pr.merged),
              mergeable: pr.mergeable,
              author: pr.user?.login ?? "unknown",
              head: { ref: pr.head.ref, sha: pr.head.sha },
              base: { ref: pr.base.ref },
              additions: pr.additions,
              deletions: pr.deletions,
              changedFiles: pr.changed_files,
              url: pr.html_url,
              body: pr.body ?? "",
              checks,
              files: filesRes.data.map((f) => ({
                filename: f.filename,
                status: f.status,
                additions: f.additions,
                deletions: f.deletions,
                ...(params.includePatches && f.patch ? { patch: f.patch } : {}),
              })),
              reviewComments: reviewCommentsRes.data.map((c) => ({
                id: c.id,
                path: c.path,
                line: c.line ?? c.original_line ?? null,
                author: c.user?.login ?? "unknown",
                createdAt: c.created_at,
                body: c.body,
              })),
              discussionComments: issueCommentsRes.data.map((c) => ({
                id: c.id,
                author: c.user?.login ?? "unknown",
                createdAt: c.created_at,
                body: c.body ?? "",
              })),
            },
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, `读取 PR #${params.pullNumber}`).message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_pr_create",
      ...GITHUB_LOADOUT,
      label: "GitHub · 创建 Pull Request",
      description:
        "Create a Pull Request from a pushed remote branch (defaults to draft=true). Requires explicit user approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        title: Type.String({ minLength: 1, maxLength: 256 }),
        head: Type.String({ minLength: 1, description: "Source branch name on GitHub" }),
        base: Type.Optional(Type.String({ description: "Target base branch (default: main)" })),
        body: Type.String({ description: "Markdown PR description" }),
        draft: Type.Optional(Type.Boolean({ description: "Create as Draft PR (default: true)" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const res = await octokit.rest.pulls.create({
            owner: slug.owner,
            repo: slug.repo,
            title: params.title.trim(),
            head: params.head.trim(),
            base: params.base?.trim() || "main",
            body: params.body,
            draft: params.draft ?? true,
          });
          return ok(
            JSON.stringify(
              {
                ok: true,
                repo: slug.fullName,
                number: res.data.number,
                draft: Boolean(res.data.draft),
                url: res.data.html_url,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, "创建 GitHub PR").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_pr_comment",
      ...GITHUB_LOADOUT,
      label: "GitHub · 发表 PR 评语",
      description:
        "Post a discussion comment on a PR, or reply to an inline review comment by `inReplyToCommentId`. Requires approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        pullNumber: Type.Integer({ minimum: 1 }),
        body: Type.String({ minLength: 1 }),
        inReplyToCommentId: Type.Optional(Type.Integer({ minimum: 1, description: "Inline review comment id to reply to" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          if (params.inReplyToCommentId !== undefined) {
            const res = await octokit.rest.pulls.createReplyForReviewComment({
              owner: slug.owner,
              repo: slug.repo,
              pull_number: params.pullNumber,
              comment_id: params.inReplyToCommentId,
              body: params.body.trim(),
            });
            return ok(JSON.stringify({ ok: true, id: res.data.id, url: res.data.html_url }, null, 2));
          }
          const res = await octokit.rest.issues.createComment({
            owner: slug.owner,
            repo: slug.repo,
            issue_number: params.pullNumber,
            body: params.body.trim(),
          });
          return ok(JSON.stringify({ ok: true, id: res.data.id, url: res.data.html_url }, null, 2));
        } catch (error) {
          return fail(normalizeGitHubError(error, `评论 PR #${params.pullNumber}`).message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_pr_merge",
      ...GITHUB_LOADOUT,
      label: "GitHub · 合并 Pull Request",
      description:
        "Merge an open Pull Request on GitHub (squash, merge, or rebase). Always requires explicit user approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        pullNumber: Type.Integer({ minimum: 1 }),
        mergeMethod: Type.Optional(Type.Union([Type.Literal("squash"), Type.Literal("merge"), Type.Literal("rebase")])),
        commitTitle: Type.Optional(Type.String()),
        sha: Type.Optional(Type.String({ description: "Expected head commit SHA to guard against racing pushes" })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const res = await octokit.rest.pulls.merge({
            owner: slug.owner,
            repo: slug.repo,
            pull_number: params.pullNumber,
            merge_method: params.mergeMethod ?? "squash",
            ...(params.commitTitle?.trim() ? { commit_title: params.commitTitle.trim() } : {}),
            ...(params.sha?.trim() ? { sha: params.sha.trim() } : {}),
          });
          return ok(
            JSON.stringify(
              {
                ok: true,
                repo: slug.fullName,
                pullNumber: params.pullNumber,
                merged: res.data.merged,
                sha: res.data.sha,
                message: res.data.message,
              },
              null,
              2,
            ),
          );
        } catch (error) {
          return fail(normalizeGitHubError(error, `合并 PR #${params.pullNumber}`).message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_actions_runs",
      ...GITHUB_LOADOUT,
      label: "GitHub · 查询 Actions 运行记录",
      description:
        "List recent GitHub Actions workflow runs for a repository. Supports optional branch and status filters.",
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        repo: repoParam,
        branch: Type.Optional(Type.String()),
        status: Type.Optional(
          Type.Union([
            Type.Literal("completed"),
            Type.Literal("action_required"),
            Type.Literal("cancelled"),
            Type.Literal("failure"),
            Type.Literal("neutral"),
            Type.Literal("skipped"),
            Type.Literal("stale"),
            Type.Literal("success"),
            Type.Literal("timed_out"),
            Type.Literal("in_progress"),
            Type.Literal("queued"),
          ]),
        ),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { octokit, slug } = await getClientAndRepo(bridge, params.repo, signal);
          const res = await octokit.rest.actions.listWorkflowRunsForRepo({
            owner: slug.owner,
            repo: slug.repo,
            per_page: params.limit ?? 10,
            ...(params.branch?.trim() ? { branch: params.branch.trim() } : {}),
            ...(params.status ? { status: params.status } : {}),
          });
          const runs = res.data.workflow_runs.map((r) => ({
            id: r.id,
            runNumber: r.run_number,
            name: r.name,
            branch: r.head_branch,
            sha: r.head_sha?.slice(0, 8) ?? "",
            event: r.event,
            status: r.status,
            conclusion: r.conclusion,
            updatedAt: r.updated_at,
            url: r.html_url,
          }));
          return boundedUntrusted(bridge, `github:${slug.fullName}:actions`, `github-actions-${slug.repo}`, {
            repo: slug.fullName,
            count: runs.length,
            runs,
          });
        } catch (error) {
          return fail(normalizeGitHubError(error, "查询 GitHub Actions").message);
        }
      },
    }),
  );

  pi.registerTool(
    defineTool({
      name: "github_push_branch",
      ...GITHUB_LOADOUT,
      label: "GitHub · 推送本地分支",
      description:
        "Push a local Git branch to its matching GitHub repository (non-force push). Requires explicit user approval.",
      annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
      parameters: Type.Object({
        repo: repoParam,
        repoDir: Type.String({ description: "Absolute path to the local git repository" }),
        branch: Type.String({ description: "Local branch name to push" }),
      }),
      async execute(_toolCallId, params, signal) {
        const bridge = getToolHostBridge(signal) as GitHubHostBridge | null;
        if (!bridge) return fail(NO_HOST);
        try {
          const { slug, token } = await getClientAndRepo(bridge, params.repo, signal);
          const result = await pushBranch({
            repoDir: params.repoDir,
            repo: slug,
            branch: params.branch,
            token,
            signal,
          });
          return ok(JSON.stringify(result, null, 2));
        } catch (error) {
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    }),
  );
}
