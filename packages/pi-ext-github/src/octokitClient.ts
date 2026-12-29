import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type GitHubApiErrorKind =
  | "auth"
  | "forbidden"
  | "not_found"
  | "rate_limit"
  | "validation"
  | "conflict"
  | "unavailable"
  | "network"
  | "aborted"
  | "unknown";

export class GitHubApiError extends Error {
  constructor(
    readonly kind: GitHubApiErrorKind,
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export type FetchLike = typeof fetch;

export interface GitHubClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface GitHubUserRef {
  readonly login?: string | null;
}

interface GitHubLabelRef {
  readonly name?: string;
}

interface GitHubRepoItem {
  readonly full_name: string;
  readonly default_branch?: string | null;
  readonly private: boolean;
  readonly description?: string | null;
  readonly html_url: string;
  readonly updated_at?: string | null;
  readonly open_issues_count?: number;
  readonly permissions?: { readonly admin?: boolean; readonly push?: boolean; readonly pull?: boolean } | null;
}

interface GitHubNotificationItem {
  readonly id: string;
  readonly unread: boolean;
  readonly reason: string;
  readonly updated_at: string;
  readonly repository: { readonly name: string; readonly full_name: string; readonly html_url?: string };
  readonly subject: { readonly title: string; readonly type: string; readonly url?: string | null };
}

interface GitHubIssueItem {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly body?: string | null;
  readonly html_url: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly comments: number;
  readonly user?: GitHubUserRef | null;
  readonly assignees?: readonly { readonly login: string }[] | null;
  readonly labels: readonly (string | GitHubLabelRef)[];
  readonly pull_request?: unknown;
}

interface GitHubCommentItem {
  readonly id: number;
  readonly body?: string | null;
  readonly html_url: string;
  readonly created_at: string;
  readonly updated_at?: string;
  readonly user?: GitHubUserRef | null;
}

interface GitHubPullListItem {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly draft?: boolean;
  readonly html_url: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly user?: GitHubUserRef | null;
  readonly labels: readonly (string | GitHubLabelRef)[];
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string; readonly sha?: string };
}

interface GitHubPullDetail extends GitHubPullListItem {
  readonly body?: string | null;
  readonly merged?: boolean;
  readonly mergeable?: boolean | null;
  readonly mergeable_state?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly changed_files?: number;
  readonly commits?: number;
}

interface GitHubPullFileItem {
  readonly filename: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
}

interface GitHubReviewCommentItem {
  readonly id: number;
  readonly path: string;
  readonly line?: number | null;
  readonly original_line?: number | null;
  readonly body: string;
  readonly created_at: string;
  readonly html_url?: string;
  readonly user?: GitHubUserRef | null;
}

interface GitHubCheckRunItem {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly html_url?: string | null;
}

interface GitHubWorkflowRunItem {
  readonly id: number;
  readonly run_number: number;
  readonly name?: string | null;
  readonly status?: string | null;
  readonly conclusion?: string | null;
  readonly head_branch?: string | null;
  readonly head_sha: string;
  readonly event: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly html_url: string;
}

interface OctokitResponse<T> {
  readonly data: T;
  readonly status?: number;
  readonly headers?: Record<string, string | undefined>;
}

/** Structural contract for the host-provided `@octokit/rest` client (keeps extension decoupled from third-party package imports). */
export interface GitHubOctokitClient {
  readonly rest: {
    readonly users: {
      getAuthenticated(): Promise<OctokitResponse<{ readonly login: string; readonly name?: string | null }>>;
    };
    readonly activity: {
      listNotificationsForAuthenticatedUser(params: {
        readonly all?: boolean;
        readonly participating?: boolean;
        readonly since?: string;
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubNotificationItem[]>>;
    };
    readonly repos: {
      listForAuthenticatedUser(params: {
        readonly affiliation?: string;
        readonly sort?: string;
        readonly direction?: string;
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubRepoItem[]>>;
    };
    readonly issues: {
      listForRepo(params: {
        readonly owner: string;
        readonly repo: string;
        readonly state?: "open" | "closed" | "all";
        readonly labels?: string;
        readonly since?: string;
        readonly sort?: "created" | "updated" | "comments";
        readonly direction?: "asc" | "desc";
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubIssueItem[]>>;
      get(params: {
        readonly owner: string;
        readonly repo: string;
        readonly issue_number: number;
      }): Promise<OctokitResponse<GitHubIssueItem>>;
      listComments(params: {
        readonly owner: string;
        readonly repo: string;
        readonly issue_number: number;
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubCommentItem[]>>;
      create(params: {
        readonly owner: string;
        readonly repo: string;
        readonly title: string;
        readonly body?: string;
        readonly labels?: readonly string[];
      }): Promise<OctokitResponse<GitHubIssueItem>>;
      update(params: {
        readonly owner: string;
        readonly repo: string;
        readonly issue_number: number;
        readonly state?: "open" | "closed";
        readonly labels?: readonly string[];
      }): Promise<OctokitResponse<GitHubIssueItem>>;
      createComment(params: {
        readonly owner: string;
        readonly repo: string;
        readonly issue_number: number;
        readonly body: string;
      }): Promise<OctokitResponse<GitHubCommentItem>>;
    };
    readonly pulls: {
      list(params: {
        readonly owner: string;
        readonly repo: string;
        readonly state?: "open" | "closed" | "all";
        readonly head?: string;
        readonly base?: string;
        readonly sort?: "created" | "updated" | "popularity" | "long-running";
        readonly direction?: "asc" | "desc";
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubPullListItem[]>>;
      get(params: {
        readonly owner: string;
        readonly repo: string;
        readonly pull_number: number;
      }): Promise<OctokitResponse<GitHubPullDetail>>;
      listFiles(params: {
        readonly owner: string;
        readonly repo: string;
        readonly pull_number: number;
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubPullFileItem[]>>;
      listReviewComments(params: {
        readonly owner: string;
        readonly repo: string;
        readonly pull_number: number;
        readonly per_page?: number;
      }): Promise<OctokitResponse<readonly GitHubReviewCommentItem[]>>;
      create(params: {
        readonly owner: string;
        readonly repo: string;
        readonly title: string;
        readonly body?: string;
        readonly head: string;
        readonly base: string;
        readonly draft?: boolean;
      }): Promise<OctokitResponse<GitHubPullDetail>>;
      createReplyForReviewComment(params: {
        readonly owner: string;
        readonly repo: string;
        readonly pull_number: number;
        readonly comment_id: number;
        readonly body: string;
      }): Promise<OctokitResponse<GitHubCommentItem>>;
      merge(params: {
        readonly owner: string;
        readonly repo: string;
        readonly pull_number: number;
        readonly merge_method?: "merge" | "squash" | "rebase";
        readonly commit_title?: string;
      }): Promise<OctokitResponse<{ readonly merged: boolean; readonly sha?: string; readonly message?: string }>>;
    };
    readonly checks: {
      listForRef(params: {
        readonly owner: string;
        readonly repo: string;
        readonly ref: string;
        readonly per_page?: number;
      }): Promise<OctokitResponse<{ readonly total_count: number; readonly check_runs: readonly GitHubCheckRunItem[] }>>;
    };
    readonly actions: {
      listWorkflowRunsForRepo(params: {
        readonly owner: string;
        readonly repo: string;
        readonly branch?: string;
        readonly status?: "completed" | "action_required" | "cancelled" | "failure" | "neutral" | "skipped" | "stale" | "success" | "timed_out" | "in_progress" | "queued" | "requested" | "waiting" | "pending";
        readonly per_page?: number;
      }): Promise<OctokitResponse<{ readonly total_count: number; readonly workflow_runs: readonly GitHubWorkflowRunItem[] }>>;
    };
  };
}

type OctokitConstructor = new (options: Record<string, unknown>) => GitHubOctokitClient;

interface OctokitModule {
  readonly Octokit: OctokitConstructor;
}

const OCTOKIT_PACKAGE = "@octokit/rest";

function isOctokitModule(value: unknown): value is OctokitModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "Octokit" in value &&
    typeof (value as { Octokit?: unknown }).Octokit === "function"
  );
}

function collectAncestorPackageJson(startDir: string, out: Set<string>): void {
  let current = resolve(startDir);
  const { root } = parse(current);
  while (true) {
    out.add(join(current, "package.json"));
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Host-agnostic package anchor discovery (same pattern as `pi-ext-office-docs`) so `@octokit/rest`
 * resolves seamlessly in monorepo dev, Vitest, and packaged `Jinn.app/Contents/Resources/app.asar`.
 */
function discoverRuntimeAnchors(moduleUrl: string): readonly string[] {
  const anchors = new Set<string>();
  const resourcesPath =
    typeof process.resourcesPath === "string" && process.resourcesPath.length > 0
      ? process.resourcesPath
      : null;
  if (resourcesPath) {
    anchors.add(join(resourcesPath, "app.asar", "package.json"));
    anchors.add(join(resourcesPath, "package.json"));
  }
  const npmPackageJson = process.env.npm_package_json?.trim();
  if (npmPackageJson && isAbsolute(npmPackageJson)) {
    anchors.add(npmPackageJson);
  }
  const entryArg = process.argv[1]?.trim();
  if (entryArg && isAbsolute(entryArg)) {
    collectAncestorPackageJson(dirname(entryArg), anchors);
  }
  collectAncestorPackageJson(process.cwd(), anchors);
  collectAncestorPackageJson(dirname(fileURLToPath(moduleUrl)), anchors);
  return [...anchors];
}

let cachedOctokitCtor: OctokitConstructor | null = null;

async function loadOctokitCtor(): Promise<OctokitConstructor> {
  if (cachedOctokitCtor) return cachedOctokitCtor;
  try {
    const direct: unknown = await import(OCTOKIT_PACKAGE);
    if (isOctokitModule(direct)) {
      cachedOctokitCtor = direct.Octokit;
      return direct.Octokit;
    }
  } catch {
    // Fall through to runtime anchor discovery.
  }

  for (const anchor of discoverRuntimeAnchors(import.meta.url)) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const resolvedPath = req.resolve(OCTOKIT_PACKAGE);
      const loaded: unknown = await import(pathToFileURL(resolvedPath).href);
      if (isOctokitModule(loaded)) {
        cachedOctokitCtor = loaded.Octokit;
        return loaded.Octokit;
      }
    } catch {
      // Try next anchor.
    }
  }
  throw new Error(
    "无法加载官方 GitHub SDK（@octokit/rest）。请确认依赖已安装并重新构建应用；本次请求未发出。",
  );
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Creates a bounded, signal-aware Octokit REST client backed by the official `@octokit/rest` SDK. */
export async function createGitHubClient(
  token: string,
  options: GitHubClientOptions = {},
): Promise<GitHubOctokitClient> {
  const OctokitCtor = await loadOctokitCtor();
  const baseFetch: FetchLike = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const wrappedFetch: FetchLike = async (input, init) => {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => {
      timeoutController.abort(new Error(`GitHub API 请求超时（>${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    timer.unref?.();

    const signals = [timeoutController.signal];
    if (options.signal) signals.push(options.signal);
    if (init?.signal) signals.push(init.signal);
    const combinedSignal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    try {
      return await baseFetch(input, { ...init, signal: combinedSignal });
    } finally {
      clearTimeout(timer);
    }
  };

  return new OctokitCtor({
    auth: token,
    userAgent: "jinn-pi-ext-github/2.0.0",
    // Keep Octokit quiet on console.error; all failures flow through normalizeGitHubError.
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    request: {
      fetch: wrappedFetch,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  });
}

/** Normalizes Octokit / fetch errors into clear three-part Chinese errors (what happened, what to do, what is safe). */
export function normalizeGitHubError(error: unknown, contextLabel = "GitHub 请求"): GitHubApiError {
  if (error instanceof GitHubApiError) return error;

  const rec = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null;
  const status = typeof rec?.status === "number" ? rec.status : null;
  const rawMessage = error instanceof Error ? error.message : String(error ?? "未知错误");
  const name = error instanceof Error ? error.name : "";

  if (name === "AbortError" || /aborted|中止|取消/iu.test(rawMessage)) {
    return new GitHubApiError("aborted", status, `${contextLabel}已取消或超时（${rawMessage}）。如为写操作请先查询远端状态再决定是否重试。`);
  }

  if (status === 401) {
    return new GitHubApiError(
      "auth",
      401,
      `${contextLabel}认证失败（HTTP 401）：GitHub OAuth 授权已失效。请前往「设置 → 插件 → GitHub」重新点击「连接 GitHub」授权；本地数据未受影响。`,
    );
  }

  if (status === 403) {
    const responseHeaders =
      rec?.response && typeof rec.response === "object"
        ? ((rec.response as { headers?: Record<string, unknown> }).headers ?? {})
        : {};
    const remaining = String(responseHeaders["x-ratelimit-remaining"] ?? "");
    if (remaining === "0" || /rate limit/iu.test(rawMessage)) {
      return new GitHubApiError(
        "rate_limit",
        403,
        `${contextLabel}触发 GitHub API 速率限制（HTTP 403）。请稍后重试或减少单次拉取数量；现有数据未受影响。`,
      );
    }
    return new GitHubApiError(
      "forbidden",
      403,
      `${contextLabel}权限不足（HTTP 403：${rawMessage}）。请确认 GitHub OAuth 授权包含所需权限（repo / notifications / read:user）；未修改远端数据。`,
    );
  }

  if (status === 404) {
    return new GitHubApiError(
      "not_found",
      404,
      `${contextLabel}目标不存在或当前 Token 无权访问（HTTP 404）。请核对仓库名、Issue/PR 编号及 Token 仓库授权范围；未修改远端数据。`,
    );
  }

  if (status === 409) {
    return new GitHubApiError(
      "conflict",
      409,
      `${contextLabel}遇到状态冲突（HTTP 409：${rawMessage}），例如 PR 存在合并冲突或分支状态已变更。请先拉取最新状态解决冲突后重试。`,
    );
  }

  if (status === 422) {
    return new GitHubApiError(
      "validation",
      422,
      `${contextLabel}参数校验未通过（HTTP 422：${rawMessage}）。请核对分支名、标签或必填字段后重试；未修改远端数据。`,
    );
  }

  if (status !== null && status >= 500) {
    return new GitHubApiError(
      "unavailable",
      status,
      `${contextLabel}遇到 GitHub 服务端暂时异常（HTTP ${status}）。请稍后重试，如为写操作请先核验远端是否已生效。`,
    );
  }

  if (/fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|network/iu.test(rawMessage)) {
    return new GitHubApiError(
      "network",
      status,
      `${contextLabel}网络不可达（${rawMessage}）。请检查本机网络或代理设置后重试；本地数据未受影响。`,
    );
  }

  return new GitHubApiError("unknown", status, `${contextLabel}失败：${rawMessage}`);
}
