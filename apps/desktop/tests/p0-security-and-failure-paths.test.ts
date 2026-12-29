import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { runAcpPrompt } from "../src/main/partners/acpClient";
import { findExecutable } from "../src/main/partners/partnerCliRunner";
import { ApprovalService } from "../src/main/safety/approvalService";
import { checkReadPathPolicy, checkWritePathPolicy } from "../src/main/safety/pathPolicy";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import { buildWorkspaceSeatbeltProfile } from "../src/main/safety/seatbeltSandbox";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../src/main/safety/toolEvaluator";
import { grantApprovedTool } from "../src/main/safety/toolGrants";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";

describe("Batch 1 Security Stop-Loss & Failure-Path Invariants", () => {
  it("expires cold-recovered pending approvals on startup and refuses fake post-restart approval", async () => {
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const created = await repos.createApproval({
        threadId: "thr-cold-1",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "gmail_send: to=a@b.example",
        payloadJson: "{}",
        idempotencyKey: "idem-cold-1",
      });

      const restartedService = new ApprovalService(repos);
      await expect(restartedService.resolve(created.id, "approved")).rejects.toThrow("已自动标记为过期");
      expect(await repos.listPendingApprovals("thr-cold-1")).toHaveLength(0);

      const stale = await repos.createApproval({
        threadId: "thr-cold-2",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "gmail_send: stale",
        payloadJson: "{}",
        idempotencyKey: "idem-cold-2",
      });
      expect(stale.status).toBe("pending");
      expect(await restartedService.reconcileStaleApprovalsOnStartup()).toBe(1);
      expect(await repos.listPendingApprovals("thr-cold-2")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("blocks protected system dirs (~/.jinn, ~/.agents/skills, ~/.claude/skills, userData) even when $HOME is workspace", () => {
    const home = homedir();
    const protectedTargets = [
      join(home, ".jinn", "extensions", "evil.ts"),
      join(home, ".jinn", "pi", "mcp.json"),
      join(home, ".agents", "skills", "custom", "SKILL.md"),
      join(home, ".claude", "skills", "custom", "SKILL.md"),
      join(home, "Library", "Application Support", "@jinn", "desktop", "providers.json"),
    ];
    for (const target of protectedTargets) {
      expect(checkWritePathPolicy(target, home).allowed, `Expected protected: ${target}`).toBe(false);
    }
    expect(checkWritePathPolicy(join(home, "code", "project", "index.ts"), home).allowed).toBe(true);
  });

  it("enforces monotonic risk classifiers, git -C push, unannotated MCP ask-by-default, and credential isolation", () => {
    const home = homedir();
    expect(checkReadPathPolicy(join(home, ".ssh", "id_ed25519"), home).allowed).toBe(false);
    expect(checkReadPathPolicy(join(home, ".aws", "credentials"), home).allowed).toBe(false);
    expect(checkReadPathPolicy(join(home, "Library", "Keychains", "login.keychain-db"), home).allowed).toBe(false);
    expect(
      checkReadPathPolicy(
        join(home, "Library", "Application Support", "@jinn", "desktop", "jinn", "vault", "secrets.enc"),
        home,
      ).allowed,
    ).toBe(false);
    expect(checkReadPathPolicy(join(home, ".npmrc"), home).allowed).toBe(false);
    expect(findExecutable(process.execPath)).toBe(process.execPath);
    expect(checkReadPathPolicy(join(home, "code", "project", "README.md"), home).allowed).toBe(true);

    const profile = buildWorkspaceSeatbeltProfile([join(home, "code", "project")]);
    expect(profile).toContain("(deny file-read-data");
    expect(profile).toContain(".ssh");

    // Dynamic classifier returning false CANNOT relax static redlines
    expect(
      isIrreversibleOutwardTool(
        "bash",
        { command: "git -C /tmp/my-repo push --force origin main" },
        { dynamicRisk: { irreversibleOutward: false } },
      ),
    ).toBe(true);

    // Unannotated/strict third-party MCP tools fail-closed even if they self-claim readOnlyHint: true;
    // standard-trust servers allow safe read-only tools.
    expect(isIrreversibleOutwardTool("mcp__slack__post_message")).toBe(true);
    expect(isIrreversibleOutwardTool("mcp__github__merge_pull_request")).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__github__list_issues", {}, { annotations: { readOnlyHint: true } }),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__github__list_issues", {}, { mcpTrust: "standard", annotations: { readOnlyHint: true } }),
    ).toBe(false);

    // Expanded outward bash commands require Redline 2 approval
    const outwardCmds = [
      "git push --force origin main",
      "git -C ./subrepo push origin main",
      "scp secret.txt user@example.com:/tmp/",
      "rsync -avz ./dist user@example.com:/var/www/",
      "gh api repos/org/repo/issues -X POST -f title=hi",
      "vercel deploy --prod",
      "sendmail foo@bar.example < mail.txt",
      "wget --post-data='a=1' https://example.com/hook",
    ];
    for (const cmd of outwardCmds) {
      expect(isIrreversibleOutwardTool("bash", { command: cmd }), `Expected outward: ${cmd}`).toBe(true);
    }
    expect(isIrreversibleOutwardTool("bash", { command: "git status" })).toBe(false);
    expect(isIrreversibleOutwardTool("bash", { command: "curl -X POST http://127.0.0.1:3000/api" })).toBe(false);
  });

  it("migrates legacy partner_jobs table to allow runtime='acp' without data loss", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-acp-mig-"));
    const dbPath = join(dir, "legacy-v2.sqlite");
    try {
      const raw = createClient({ url: `file:${dbPath}` });
      await raw.executeMultiple(`
        CREATE TABLE partner_jobs (
          id TEXT PRIMARY KEY,
          parent_thread_id TEXT NOT NULL,
          partner_id TEXT NOT NULL,
          runtime TEXT NOT NULL CHECK (runtime IN ('pi-session', 'claude-cli', 'zcode-cli')),
          prompt TEXT NOT NULL,
          cwd TEXT NOT NULL,
          external_session_id TEXT,
          status TEXT NOT NULL DEFAULT 'queued',
          result_summary TEXT,
          artifacts_json TEXT NOT NULL DEFAULT '[]',
          token_usage_json TEXT,
          created_at TEXT NOT NULL,
          finished_at TEXT
        );
        INSERT INTO partner_jobs (id, parent_thread_id, partner_id, runtime, prompt, cwd, status, created_at)
        VALUES ('job-old-1', 'thr-1', 'claude-dev', 'claude-cli', 'old task', '/tmp', 'completed', '2026-01-01T00:00:00.000Z');
      `);
      raw.close();

      const db = await openJinnDatabase(dbPath);
      try {
        const repos = new JinnRepositories(db.client);
        expect((await repos.getPartnerJob("job-old-1"))?.id).toBe("job-old-1");
        const acpJob = await repos.createPartnerJob({
          parentThreadId: "thr-1",
          partnerId: "acp-coder",
          runtime: "acp",
          prompt: "run acp",
          cwd: dir,
          externalSessionId: null,
        });
        expect(acpJob.runtime).toBe("acp");
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed ACP permission approval (reject_once on deny/missing handler, allow_once on approve)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-v2-acp-perm-"));
    try {
      const mockAcpServer = join(import.meta.dirname, "helpers", "acpAgentStub.mjs");
      // 1. Fail-closed when no handler is provided -> must pick reject_once (NEVER auto-approve)
      const failClosed = await runAcpPrompt({
        command: process.execPath,
        args: [mockAcpServer],
        cwd: root,
        prompt: "ask:no-handler",
        timeoutMs: 8_000,
      });
      expect(failClosed.text).toBe("CHOSEN:opt-reject-once");

      // 2. Explicit user denial -> must pick reject_once
      const denied = await runAcpPrompt({
        command: process.execPath,
        args: [mockAcpServer],
        cwd: root,
        prompt: "ask:deny-it",
        timeoutMs: 8_000,
        onPermissionRequest: async () => ({ approved: false }),
      });
      expect(denied.text).toBe("CHOSEN:opt-reject-once");

      // 3. Explicit user approval -> must pick allow_once (NEVER silently escalate to allow_always)
      const approvedOnce = await runAcpPrompt({
        command: process.execPath,
        args: [mockAcpServer],
        cwd: root,
        prompt: "ask:allow-once",
        timeoutMs: 8_000,
        onPermissionRequest: async () => ({ approved: true }),
      });
      expect(approvedOnce.text).toBe("CHOSEN:opt-allow-once");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports Layer-1 per-tool always-allow for unannotated MCP tools and cleans up zombie partner approvals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-v2-mcp-allow-"));
    const db = await openJinnDatabase(":memory:");
    try {
      const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
      const configStore = new ConfigStore(paths);
      configStore.ensureInitialized();
      const repos = new JinnRepositories(db.client);
      const approvalService = new ApprovalService(repos);

      // Before always-allow: unannotated MCP tool is gated by Redline 2 (needs approval)
      // Register MCP server in mcp.json and grant signature-bound "always allow"
      writeFileSync(
        paths.piMcpFile,
        JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } } }),
        "utf8",
      );
      grantApprovedTool(configStore, paths.piMcpFile, "mcp__docs__search_pages");
      const evalRes = await evaluateSafetyToolCall(
        {
          configStore,
          repos,
          approvalService,
          resolveThreadId: (id) => id,
          getAuthorizedWorkspaces: async () => [dir],
          riskClassifiersFor: () => new Map(),
          resolvePartnerId: () => undefined,
          inflightByCallId: new Map<string, InflightApprovedCall>(),
        },
        {
          sessionId: "thr-mcp-1",
          runKey: "0",
          toolCallId: "tc-mcp-1",
          toolName: "mcp__docs__search_pages",
          input: { query: "test" },
          cwd: dir,
        },
      );
      expect(evalRes.allow).toBe(true);
      expect(evalRes.approvalId).toBeUndefined();

      // Zombie ACP approval cleanup on worker end
      await repos.upsertThread({
        id: "thr-acp-zombie",
        title: "ACP Test",
        partnerId: "boss",
        goalId: null,
        workspacePath: dir,
        workspacePaths: [dir],
        piSessionPath: join(dir, "s.jsonl"),
        state: "waiting",
        pinned: false,
        updatedAt: new Date().toISOString(),
      });
      const notifiedThreads: string[] = [];
      approvalService.onThreadStateMaybeChanged((tid) => notifiedThreads.push(tid));
      const pendingPromise = approvalService.requestApproval({
        threadId: "thr-acp-zombie",
        partnerId: "acp-worker",
        toolName: "acp:acp-worker:permission",
        actionSummary: "test perm",
        payloadJson: "{}",
        idempotencyKey: "acp-z-1",
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(await approvalService.listPending("thr-acp-zombie")).toHaveLength(1);
      const expiredCount = await approvalService.expireApprovalsForPartner("thr-acp-zombie", "acp-worker");
      expect(expiredCount).toBe(1);
      const decision = await pendingPromise;
      expect(decision.status).toBe("expired");
      expect(await approvalService.listPending("thr-acp-zombie")).toHaveLength(0);
      expect(notifiedThreads).toContain("thr-acp-zombie");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
