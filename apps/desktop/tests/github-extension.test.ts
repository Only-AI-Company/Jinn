import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  getJinnHostBridge,
  setJinnHostBridge,
  type ExtensionConfigRegistration,
  type HostExtensionCursorRecord,
  type HostInboxItemRecord,
  type InboxIngestInput,
  type InboxSourceRegistration,
  type OAuthAccountSummary,
  type OAuthProviderSpec,
  type ToolRiskClassifier,
} from "@jinn/host-sdk";
import { listOptionalOfficialPackagePaths } from "../src/main/pi/extensionSources";
import { resolveBuiltinPiPackagesDir } from "../src/main/pi/smokeLoader";
import jinnGitHubExtension, {
  CLIENT_ID_SECRET_NAME,
  CLIENT_SECRET_SECRET_NAME,
  DEFAULT_GITHUB_SCOPES,
  EXTENSION_ID,
  OAUTH_SLOT_KEY,
  connectGitHubAccount,
  disconnectGitHubAccount,
  parseRepoSlug,
  probeGitHubConnection,
  pushBranch,
  registerGitHubInboxSource,
  registerGitHubRiskClassifiers,
  registerGitHubTools,
  setBuiltinGitHubClient,
  syncGitHubIntoInbox,
  validateBranchName,
} from "../../../packages/pi-ext-github/src/index";
import type { GitHubHostBridge } from "../../../packages/pi-ext-github/src/config";

interface FakeGitHubBridgeState {
  readonly secrets: Map<string, string>;
  readonly cursors: Map<string, HostExtensionCursorRecord>;
  readonly oauthTokens: Map<string, { readonly access: string; readonly scope?: string; readonly label?: string }>;
  readonly oauthLoginSpecs: OAuthProviderSpec[];
  readonly inboxItems: Map<string, HostInboxItemRecord>;
  readonly blobs: Array<{ readonly label: string; readonly bytes: Uint8Array; readonly ext?: string; readonly path: string }>;
  readonly riskClassifiers: Map<string, ToolRiskClassifier>;
  source: InboxSourceRegistration | null;
  configPanel: ExtensionConfigRegistration | null;
}

function createFakeBridge(): { readonly bridge: GitHubHostBridge; readonly state: FakeGitHubBridgeState } {
  const state: FakeGitHubBridgeState = {
    secrets: new Map(),
    cursors: new Map(),
    oauthTokens: new Map(),
    oauthLoginSpecs: [],
    inboxItems: new Map(),
    blobs: [],
    riskClassifiers: new Map(),
    source: null,
    configPanel: null,
  };

  const bridge: GitHubHostBridge = {
    secrets: {
      async get(name) {
        return state.secrets.get(name) ?? null;
      },
      async set(name, value) {
        state.secrets.set(name, value);
      },
      async listNames() {
        return [...state.secrets.keys()];
      },
      async delete(name) {
        return state.secrets.delete(name);
      },
    },
    cursors: {
      async get(extensionId, cursorKey) {
        return state.cursors.get(`${extensionId}:${cursorKey}`) ?? null;
      },
      async set(extensionId, cursorKey, cursorValue, watchedRefs = []) {
        const rec: HostExtensionCursorRecord = {
          extensionId,
          cursorKey,
          cursorValue,
          watchedRefs: [...watchedRefs],
          updatedAt: new Date().toISOString(),
          lastError: null,
          failCount: 0,
        };
        state.cursors.set(`${extensionId}:${cursorKey}`, rec);
        return rec;
      },
    },
    oauth: {
      async startLogin(spec) {
        state.oauthLoginSpecs.push(spec);
        const scope = spec.scopes.join(" ");
        state.oauthTokens.set(spec.slotKey, {
          access: "gho_fake_oauth_access_token",
          scope,
          label: spec.label,
        });
        return { slotKey: spec.slotKey, expires: Number.MAX_SAFE_INTEGER, scope };
      },
      async getValidAccessToken(slotKey) {
        return state.oauthTokens.get(slotKey)?.access ?? null;
      },
      async listAccounts(prefix) {
        const items: OAuthAccountSummary[] = [];
        for (const [slotKey, entry] of state.oauthTokens.entries()) {
          if (prefix && !slotKey.startsWith(prefix)) continue;
          items.push({
            slotKey,
            expires: Number.MAX_SAFE_INTEGER,
            scope: entry.scope,
            label: entry.label,
          });
        }
        return items;
      },
      async logout(slotKey) {
        return state.oauthTokens.delete(slotKey);
      },
      async moveAccount(fromSlotKey, toSlotKey) {
        const val = state.oauthTokens.get(fromSlotKey);
        if (!val) return false;
        state.oauthTokens.delete(fromSlotKey);
        state.oauthTokens.set(toSlotKey, val);
        return true;
      },
    },
    inbox: {
      async list() {
        return [...state.inboxItems.values()];
      },
      async read(id) {
        return state.inboxItems.get(id) ?? null;
      },
      async ingest(input: InboxIngestInput) {
        const dedupeKey = `${input.sourceExtensionId}:${input.externalId ?? input.title}`;
        const existing = state.inboxItems.get(dedupeKey);
        if (existing) return { item: existing, deduplicated: true };
        const now = new Date().toISOString();
        const item: HostInboxItemRecord = {
          id: `inb-${state.inboxItems.size + 1}`,
          sourceExtensionId: input.sourceExtensionId,
          externalId: input.externalId ?? null,
          title: input.title,
          parts: [...input.parts],
          snapshotText: input.snapshotText ?? null,
          snapshotStatus: "ok",
          status: "unread",
          threadId: null,
          createdAt: now,
          updatedAt: now,
        };
        state.inboxItems.set(dedupeKey, item);
        return { item, deduplicated: false };
      },
      async updateStatus() {
        throw new Error("not used");
      },
      async remove() {
        return false;
      },
      registerSource(source) {
        state.source = source;
        return source;
      },
      unregisterSource() {
        state.source = null;
      },
    },
    ui: {
      registerExtensionConfig(config) {
        state.configPanel = config;
      },
      unregisterExtensionConfig() {
        state.configPanel = null;
      },
    },
    safety: {
      registerRiskClassifier(_sessionId, toolName, classifier) {
        state.riskClassifiers.set(toolName, classifier);
      },
      getAuthorizedWorkspaces: async () => [],
      evaluateToolCall: async () => ({ allow: true, threadId: "t1" }),
      finishApprovedToolCall: async () => undefined,
      endRun: async () => undefined,
      registerSessionPartner: () => undefined,
      requestApproval: async () => ({ approvalId: "a1", status: "approved", note: null }),
      listPendingApprovals: async () => [],
      checkIdempotency: async () => null,
      recordActionAudit: async () => {
        throw new Error("not used");
      },
      redactSecrets: async (t) => t,
      spillLargeOutput: async (label, content) => ({ blobPath: `/tmp/${label}.txt`, totalBytes: Buffer.byteLength(content) }),
      recordRunTelemetry: async () => undefined,
    },
    blobs: {
      async save(label, bytes, fileExtension) {
        const path = `/tmp/jinn-test-blobs/${label}${fileExtension ?? ".txt"}`;
        state.blobs.push({ label, bytes, ext: fileExtension, path });
        return { blobPath: path, totalBytes: bytes.byteLength };
      },
    },
  };

  return { bridge, state };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function makeFakeFetch(
  routes: Readonly<Record<string, (req: { readonly method: string; readonly url: URL; readonly body: unknown }) => Response | Promise<Response>>>,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const key = `${method} ${url.pathname}`;
    const handler = routes[key];
    if (!handler) {
      return jsonResponse({ message: `Unmocked route: ${key}` }, 404);
    }
    let parsedBody: unknown = undefined;
    if (typeof init?.body === "string" && init.body.trim()) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    return handler({ method, url, body: parsedBody });
  }) as typeof fetch;
}

const tempDirs: string[] = [];
const previousBridge = getJinnHostBridge();

afterEach(() => {
  setBuiltinGitHubClient("", "");
  setJinnHostBridge(previousBridge);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("@jinn/pi-ext-github — standard GitHub OAuth 2.0 extension", () => {
  it("is automatically discovered as an official optional Pi package", () => {
    const optionalPaths = listOptionalOfficialPackagePaths(resolveBuiltinPiPackagesDir());
    expect(optionalPaths.some((p) => p.endsWith("pi-ext-github"))).toBe(true);
  });

  it("parses repo slugs and validates branch names without artificial prefix restrictions", () => {
    expect(parseRepoSlug("octocat/hello-world").fullName).toBe("octocat/hello-world");
    expect(parseRepoSlug("https://github.com/octocat/hello-world.git").fullName).toBe("octocat/hello-world");
    expect(parseRepoSlug("git@github.com:octocat/hello-world.git").fullName).toBe("octocat/hello-world");
    expect(() => parseRepoSlug("invalid-slug")).toThrow();

    expect(validateBranchName("feat/login")).toBe("feat/login");
    expect(validateBranchName("main")).toBe("main");
    expect(() => validateBranchName("feat/a:main")).toThrow(/格式不合法/);
    expect(() => validateBranchName("-force")).toThrow(/格式不合法/);
    expect(() => validateBranchName("refs/heads/main")).toThrow(/格式不合法/);
  });

  it("keeps plugin settings strictly about OAuth connection and hides client fields when builtin client exists", () => {
    const { bridge, state } = createFakeBridge();
    registerGitHubInboxSource(bridge);

    expect(state.configPanel?.extensionId).toBe(EXTENSION_ID);
    expect(state.configPanel?.fields.map((f) => f.key)).toEqual(["clientId", "clientSecret"]);
    expect(state.configPanel?.actions?.map((a) => a.id)).toEqual(["connect", "test_connection", "disconnect"]);
    expect(state.source?.id).toBe("github");
    expect(state.source?.connectFields).toBeUndefined();
    expect(state.source?.connect).toBeUndefined();

    // When a packaged build supplies builtin-client.json, zero fields are shown — connecting is one click.
    setBuiltinGitHubClient("Ov23liBuiltinId", "builtin-secret");
    registerGitHubInboxSource(bridge);
    expect(state.configPanel?.fields).toEqual([]);
  });

  it("connects via standard GitHub OAuth scopes (repo notifications read:user), probes, and disconnects cleanly", async () => {
    const { bridge, state } = createFakeBridge();
    await bridge.secrets.set(CLIENT_ID_SECRET_NAME, "Ov23liTestClient");
    await bridge.secrets.set(CLIENT_SECRET_SECRET_NAME, "secret-xyz");

    const okFetch = makeFakeFetch({
      "GET /user": () => jsonResponse({ login: "octocat" }),
    });

    const connected = await connectGitHubAccount(bridge, { fetchImpl: okFetch });
    expect(connected.connected).toBe(true);
    expect(connected.login).toBe("octocat");
    expect(state.oauthLoginSpecs).toHaveLength(1);
    expect(state.oauthLoginSpecs[0]!.scopes).toEqual([...DEFAULT_GITHUB_SCOPES]);
    expect(state.oauthLoginSpecs[0]!.slotKey).toBe(OAUTH_SLOT_KEY);

    const probe = await probeGitHubConnection(bridge, { fetchImpl: okFetch });
    expect(probe.ok).toBe(true);
    expect(probe.login).toBe("octocat");

    const disconnected = await disconnectGitHubAccount(bridge);
    expect(disconnected.disconnected).toBe(true);
    const probeAfter = await probeGitHubConnection(bridge, { fetchImpl: okFetch });
    expect(probeAfter.ok).toBe(false);
  });

  it("syncs GitHub /notifications strictly with deduplication and fails closed on HTTP 403 (zero silent fallback)", async () => {
    const { bridge, state } = createFakeBridge();
    state.oauthTokens.set(OAUTH_SLOT_KEY, { access: "gho_sync_token", scope: "repo notifications read:user" });

    const fetchImpl = makeFakeFetch({
      "GET /user": () => jsonResponse({ login: "octocat" }),
      "GET /notifications": () =>
        jsonResponse([
          {
            id: "1001",
            reason: "review_requested",
            updated_at: "2026-12-25T10:10:00Z",
            subject: {
              title: "Add retry backoff",
              type: "PullRequest",
              url: "https://api.github.com/repos/octocat/hello-world/pulls/13",
            },
            repository: {
              name: "hello-world",
              full_name: "octocat/hello-world",
              html_url: "https://github.com/octocat/hello-world",
            },
          },
          {
            id: "1002",
            reason: "assign",
            updated_at: "2026-12-25T10:15:00Z",
            subject: {
              title: "Fix login timeout",
              type: "Issue",
              url: "https://api.github.com/repos/octocat/hello-world/issues/12",
            },
            repository: {
              name: "hello-world",
              full_name: "octocat/hello-world",
              html_url: "https://github.com/octocat/hello-world",
            },
          },
        ]),
    });

    const first = await syncGitHubIntoInbox(bridge, { fetchImpl });
    expect(first.ingestedCount).toBe(2);
    expect(first.deduplicatedCount).toBe(0);

    const second = await syncGitHubIntoInbox(bridge, { fetchImpl });
    expect(second.ingestedCount).toBe(0);
    expect(second.deduplicatedCount).toBe(2);

    // Missing `notifications` scope must fail closed with clear guidance — never silently fall back.
    const forbiddenFetch = makeFakeFetch({
      "GET /user": () => jsonResponse({ login: "octocat" }),
      "GET /notifications": () => jsonResponse({ message: "Resource not accessible" }, 403),
    });
    await expect(syncGitHubIntoInbox(bridge, { fetchImpl: forbiddenFetch })).rejects.toThrow(/notifications/);
  });

  it("registers risk classifiers and executes GitHub tools including repos list and blob spill", async () => {
    const { bridge, state } = createFakeBridge();
    setJinnHostBridge(bridge as never, () => ({
      extensionId: EXTENSION_ID,
      facets: ["secrets", "cursors", "oauth", "inbox", "ui", "safety", "blobs"],
    }));
    const scopedBridge = getJinnHostBridge() as unknown as GitHubHostBridge;
    await scopedBridge.oauth.startLogin({
      slotKey: OAUTH_SLOT_KEY,
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      clientId: "Ov23liTest",
      scopes: [...DEFAULT_GITHUB_SCOPES],
    });

    registerGitHubRiskClassifiers(scopedBridge, "sess-1");
    expect(state.riskClassifiers.has("github_pr_merge")).toBe(true);
    expect(state.riskClassifiers.has("github_push_branch")).toBe(true);
    const mergeRisk = await state.riskClassifiers.get("github_pr_merge")!({ repo: "octocat/hello-world", pullNumber: 7 });
    expect(mergeRisk.irreversibleOutward).toBe(true);
    expect(mergeRisk.targetLabel).toBe("octocat/hello-world #7");

    const tools = new Map<string, ToolDefinition>();
    const fakePi = {
      registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
      on: () => undefined,
    } as unknown as ExtensionAPI;

    const hugePatch = "+".repeat(30_000);
    const fetchImpl = makeFakeFetch({
      "GET /user/repos": () =>
        jsonResponse([
          {
            full_name: "octocat/hello-world",
            private: false,
            default_branch: "main",
            open_issues_count: 3,
            updated_at: "2026-12-25T10:00:00Z",
            description: "Sample repo",
            html_url: "https://github.com/octocat/hello-world",
          },
        ]),
      "GET /repos/octocat/hello-world/pulls/5": () =>
        jsonResponse({
          number: 5,
          title: "Huge PR",
          state: "open",
          draft: true,
          merged: false,
          mergeable: true,
          user: { login: "octocat" },
          head: { ref: "feat/huge", sha: "deadbeef" },
          base: { ref: "main" },
          additions: 1000,
          deletions: 10,
          changed_files: 1,
          html_url: "https://github.com/octocat/hello-world/pull/5",
          body: "PR body",
        }),
      "GET /repos/octocat/hello-world/pulls/5/files": () =>
        jsonResponse([{ filename: "big.ts", status: "modified", additions: 1000, deletions: 0, patch: hugePatch }]),
      "GET /repos/octocat/hello-world/pulls/5/comments": () => jsonResponse([]),
      "GET /repos/octocat/hello-world/issues/5/comments": () => jsonResponse([]),
      "GET /repos/octocat/hello-world/commits/deadbeef/check-runs": () =>
        jsonResponse({ check_runs: [{ name: "vitest", status: "completed", conclusion: "success" }] }),
      "POST /repos/octocat/hello-world/issues": ({ body }) => {
        const payload = body as { title: string };
        return jsonResponse(
          {
            number: 99,
            title: payload.title,
            state: "open",
            html_url: "https://github.com/octocat/hello-world/issues/99",
          },
          201,
        );
      },
    });

    registerGitHubTools(fakePi, { fetchImpl });

    const statusRes = await tools.get("github_status")!.execute("c1", {} as never, undefined, undefined, {} as never);
    expect((statusRes.content[0] as { text: string }).text).toContain('"connected": true');

    const reposRes = await tools.get("github_repos_list")!.execute("c1b", {} as never, undefined, undefined, {} as never);
    expect((reposRes.content[0] as { text: string }).text).toContain("octocat/hello-world");

    const prRes = await tools.get("github_pr_read")!.execute(
      "c2",
      { repo: "octocat/hello-world", pullNumber: 5, includePatches: true } as never,
      undefined,
      undefined,
      {} as never,
    );
    const prText = (prRes.content[0] as { text: string }).text;
    expect(prText).toContain("UNTRUSTED");
    expect(prText).toContain("已截断");
    expect(state.blobs.length).toBe(1);

    const createRes = await tools.get("github_issue_create")!.execute(
      "c3",
      { repo: "octocat/hello-world", title: "Test Issue", body: "Details", labels: ["bug"] } as never,
      undefined,
      undefined,
      {} as never,
    );
    expect((createRes.content[0] as { text: string }).text).toContain("issues/99");

    const entryTools: ToolDefinition[] = [];
    jinnGitHubExtension({
      registerTool: (t: ToolDefinition) => entryTools.push(t),
      on: () => undefined,
    } as unknown as ExtensionAPI);
    expect(entryTools.length).toBe(14);
  });

  it("pushBranch rejects refspec injection, mismatched origin repos, and missing local branches", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "jinn-gh-push-test-"));
    tempDirs.push(repoDir);
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "README.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:octocat/other-repo.git"], { cwd: repoDir });

    await expect(
      pushBranch({
        repoDir,
        repo: parseRepoSlug("octocat/hello-world"),
        branch: "feat/a:main",
        token: "tok",
      }),
    ).rejects.toThrow(/格式不合法/);

    execFileSync("git", ["remote", "set-url", "origin", "https://ghp_sensitive@example.invalid/octocat/other-repo.git"], { cwd: repoDir });
    let unsafeOriginMessage = "";
    try {
      await pushBranch({ repoDir, repo: parseRepoSlug("octocat/hello-world"), branch: "feat/test", token: "tok" });
    } catch (error) {
      unsafeOriginMessage = error instanceof Error ? error.message : String(error);
    }
    expect(unsafeOriginMessage).toContain("不是标准 GitHub 仓库地址");
    expect(unsafeOriginMessage).not.toContain("ghp_sensitive");

    execFileSync("git", ["remote", "set-url", "origin", "git@github.com:octocat/other-repo.git"], { cwd: repoDir });
    await expect(
      pushBranch({
        repoDir,
        repo: parseRepoSlug("octocat/hello-world"),
        branch: "feat/test",
        token: "tok",
      }),
    ).rejects.toThrow(/不一致/);

    execFileSync("git", ["remote", "set-url", "origin", "git@github.com:octocat/hello-world.git"], { cwd: repoDir });
    await expect(
      pushBranch({
        repoDir,
        repo: parseRepoSlug("octocat/hello-world"),
        branch: "feat/does-not-exist",
        token: "tok",
      }),
    ).rejects.toThrow(/本地不存在分支/);
  });
});
