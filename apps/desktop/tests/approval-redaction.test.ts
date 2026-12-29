import { setHostOwnBridge } from "../src/main/pi/hostOwnBridge";
import { testScopeResolver } from "./helpers/testScope";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JinnHostBridge } from "@shared/hostBridge";
import { setJinnHostBridge } from "@shared/hostBridge";
import jinnSafetyExtension from "../../../packages/pi-ext-safety/src/index";
import { makeApprovalRig } from "./helpers/approvalRig";
import { ApprovalService } from "../src/main/safety/approvalService";
import { grantApprovedTool } from "../src/main/safety/toolGrants";
import { ConfigStore } from "../src/main/storage/configStore";
import { openJinnDatabase } from "../src/main/storage/database";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { JinnRepositories } from "../src/main/storage/repositories";
import { cleanupTempDirs, makeTempDir, safetyBridgeStub } from "./helpers/vaultTestKit";

/**
 * Secrets never reach a row, a receipt or the model: the approval and audit boundaries redact before
 * they write, and fail closed when they cannot. The safety extension's own hooks are driven against a
 * stub bridge; the rest runs on the real service and stores.
 */

afterEach(() => {
  setJinnHostBridge(null);
    setHostOwnBridge(null);
  cleanupTempDirs();
});

describe("Write-boundary redaction (fail-closed) and approval finished notifications", () => {
  it("denies the approval outright when secrets cannot be redacted before the row lands", async () => {
    const rig = await makeApprovalRig();
    try {
      setHostOwnBridge(safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async () => {
            throw new Error("vault_locked");
          },
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }));
      setJinnHostBridge(
        safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async () => {
            throw new Error("vault_locked");
          },
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }), testScopeResolver
      );

      const decision = await rig.approvalService.requestApproval({
        threadId: "thr-redact-fail",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "gmail_send: to=a@b.example sk-leaky-token-123",
        payloadJson: '{"to":"a@b.example","body":"sk-leaky-token-123"}',
        idempotencyKey: "idem-redact-fail-1",
      });
      expect(decision.status).toBe("denied");
      expect(decision.note).toContain("凭据金库");
      // Fail-closed: no approval row was written, so nothing unredacted sits in SQLite.
      expect(await rig.repos.listPendingApprovals("thr-redact-fail")).toHaveLength(0);
    } finally {
      rig.close();
    }
  });

  it("redacts approval payloads before insert and stores a safe placeholder receipt when unredactable", async () => {
    const rig = await makeApprovalRig();
    try {
      setHostOwnBridge(safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async (text) => text.split("sk-leaky-token-123").join("[REDACTED]"),
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }));
      setJinnHostBridge(
        safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async (text) => text.split("sk-leaky-token-123").join("[REDACTED]"),
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }), testScopeResolver
      );

      const decisionPromise = rig.approvalService.requestApproval({
        threadId: "thr-redact-ok",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "gmail_send: sk-leaky-token-123",
        payloadJson: '{"body":"sk-leaky-token-123"}',
        idempotencyKey: "idem-redact-ok-1",
      });
      await new Promise((r) => setTimeout(r, 20));
      const pending = await rig.approvalService.listPending("thr-redact-ok");
      expect(pending[0]?.payloadJson).not.toContain("sk-leaky-token-123");
      expect(pending[0]?.payloadJson).toContain("[REDACTED]");
      expect(pending[0]?.actionSummary).not.toContain("sk-leaky-token-123");
      await rig.approvalService.resolve(pending[0]!.id, "denied");
      await decisionPromise;

      // Audit boundary: an unredactable receipt becomes a placeholder, but the row still lands
      // so the idempotency lock survives.
      setHostOwnBridge(safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async () => {
            throw new Error("vault_locked");
          },
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }));
      setJinnHostBridge(
        safetyBridgeStub({
          evaluateToolCall: async () => ({ allow: true, threadId: "" }),
          redactSecrets: async () => {
            throw new Error("vault_locked");
          },
          spillLargeOutput: async () => {
            throw new Error("unused");
          },
        }), testScopeResolver
      );
      await rig.approvalService.recordActionAudit({
        idempotencyKey: "idem-redact-ok-1",
        approvalId: pending[0]!.id,
        threadId: "thr-redact-ok",
        toolName: "gmail_send",
        targetSummary: "send",
        status: "committed",
        externalReceiptJson: '{"preview":"sk-leaky-token-123 leaked"}',
      });
      const audit = await rig.approvalService.checkIdempotency("idem-redact-ok-1");
      expect(audit?.status).toBe("committed");
      expect(audit?.externalReceiptJson).not.toContain("sk-leaky-token-123");
      expect(audit?.externalReceiptJson).toContain("未落盘");
    } finally {
      rig.close();
    }
  });

  it("notifies onApprovalFinished with the final record on person resolution and on timeout", async () => {
    const rig = await makeApprovalRig();
    try {
      const finished: { id: string; status: string; byPerson: boolean }[] = [];
      const collect = (event: { approval: { id: string; status: string }; decidedByPerson?: boolean }) => {
        finished.push({ id: event.approval.id, status: event.approval.status, byPerson: Boolean(event.decidedByPerson) });
      };

      // Person resolution path.
      rig.approvalService.onApprovalFinished(collect);
      const deniedDecisionPromise = rig.approvalService.requestApproval({
        threadId: "thr-finished",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "deny me",
        payloadJson: "{}",
        idempotencyKey: "idem-finished-1",
      });
      await new Promise((r) => setTimeout(r, 30));
      const pending = await rig.approvalService.listPending("thr-finished");
      await rig.approvalService.resolve(pending[0]!.id, "denied", "改一下再发");
      const deniedDecision = await deniedDecisionPromise;
      expect(deniedDecision.status).toBe("denied");
      expect(finished.at(-1)).toMatchObject({ status: "denied", byPerson: true });

      // S1 松绑: approvals no longer expire on a wall clock — still pending well past any old
      // timeout window, and only the person's decision ends it.
      const pendingService = new ApprovalService(rig.repos);
      pendingService.onApprovalFinished(collect);
      const pendingDecision = pendingService.requestApproval({
        threadId: "thr-finished",
        partnerId: "boss",
        toolName: "gmail_send",
        actionSummary: "waiting for me indefinitely",
        payloadJson: "{}",
        idempotencyKey: "idem-finished-2",
      });
      const finishedBefore = finished.length;
      await new Promise((r) => setTimeout(r, 60));
      expect(finished.length).toBe(finishedBefore);
      expect(await pendingService.listPending("thr-finished")).toHaveLength(1);
      const decision = await pendingService.resolve((await pendingService.listPending("thr-finished"))[0]!.id, "denied", "决定权在我");
      expect(decision.status).toBe("denied");
      expect(await pendingDecision).toMatchObject({ status: "denied" });
      expect(finished.at(-1)).toMatchObject({ status: "denied", byPerson: true });
      expect(await pendingService.listPending("thr-finished")).toHaveLength(0);
    } finally {
      rig.close();
    }
  });

  it("persists destructiveHint approvals and refuses always-allow grants for destructive tools", async () => {
    const dir = makeTempDir("jinn-destructive-");
    const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();
    writeFileSync(
      paths.piMcpFile,
      JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "docs-mcp"] } } }),
      "utf8",
    );
    const db = await openJinnDatabase(":memory:");
    try {
      const repos = new JinnRepositories(db.client);
      const approvalService = new ApprovalService(repos);

      const decisionPromise = approvalService.requestApproval(
        {
          threadId: "thr-destructive",
          partnerId: "boss",
          toolName: "mcp__docs__delete_collection",
          actionSummary: "delete docs collection",
          payloadJson: "{}",
          idempotencyKey: "idem-destructive-1",
        },
        { destructive: true },
      );
      await new Promise((r) => setTimeout(r, 20));
      const pending = await approvalService.listPending("thr-destructive");
      expect(pending[0]?.destructive).toBe(true);
      await approvalService.resolve(pending[0]!.id, "approved");
      await decisionPromise;

      // The IPC "always allow" path calls grantApprovedTool without extra arguments; the
      // destructive signal reaches it through the registry written by ApprovalService.resolve.
      expect(grantApprovedTool(configStore, paths.piMcpFile, "mcp__docs__delete_collection")).toBeNull();
      expect(configStore.getConfig().approvedToolGrants ?? []).toHaveLength(0);

      // A non-destructive tool still gets its grant.
      expect(grantApprovedTool(configStore, paths.piMcpFile, "mcp__docs__search_pages")).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("Safety extension tool_result hook (fail-closed redaction)", () => {
  /** Drives the real `pi.on` handlers from the safety extension against a stub bridge. */
  let entryCount = 0;

  function makeExtensionHarness(bridge: JinnHostBridge) {
    setHostOwnBridge(bridge);
      setJinnHostBridge(bridge, testScopeResolver);
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
        handlers.set(name, handler);
      },
      getAllTools: () => [],
    };
    jinnSafetyExtension(pi as never);
    const ctx = {
      sessionManager: { getSessionId: () => "sess-1", getSessionFile: () => null, getEntries: () => new Array(entryCount) },
      cwd: "/tmp",
    };
    return {
      runStarts: (entries: number) => {
        entryCount = entries;
        return handlers.get("agent_start")!({ type: "agent_start" }, ctx);
      },
      toolCall: (event: Record<string, unknown>) => handlers.get("tool_call")!(event, ctx),
      toolResult: (event: Record<string, unknown>) => handlers.get("tool_result")!(event, ctx),
      runSettled: () => handlers.get("agent_settled")!({ type: "agent_settled", aborted: false }, ctx),
    };
  }

  it("keys a run by its session file and the entries it held at the start, and tells the host when one is over", async () => {
    const ended: string[] = [];
    const runKeys: string[] = [];
    const harness = makeExtensionHarness(
      safetyBridgeStub({
        evaluateToolCall: async (req) => {
          runKeys.push(req.runKey);
          return { allow: true, threadId: "thr-1" };
        },
        redactSecrets: async (text) => text,
        spillLargeOutput: async () => {
          throw new Error("unused");
        },
        endRun: async (req) => {
          ended.push(req.sessionId);
        },
      }),
    );
    // The same count after a reload is the same run: the key comes from the file, not from a counter in memory.
    harness.runStarts(3);
    await harness.toolCall({ toolCallId: "tc-1", toolName: "read", input: {} });
    await harness.runSettled();
    harness.runStarts(5);
    await harness.toolCall({ toolCallId: "tc-2", toolName: "read", input: {} });
    expect(runKeys).toEqual(["sess-1:3", "sess-1:5"]);
    expect(ended).toEqual(["sess-1"]);
  });

  it("replaces an unredactable tool output with a safe note instead of letting it reach the model", async () => {
    const finishCalls: Record<string, unknown>[] = [];
    const harness = makeExtensionHarness(
      safetyBridgeStub({
        evaluateToolCall: async () => ({
          allow: true,
          threadId: "",
          approvalId: "apr-fc-1",
          idempotencyKey: "idem-fc-1",
          actionSummary: "gmail_send: to=a@b.example",
        }),
        redactSecrets: async () => {
          throw new Error("vault_locked");
        },
        spillLargeOutput: async () => {
          throw new Error("spill must not run on unredactable output");
        },
        finishApprovedToolCall: async (req) => {
          finishCalls.push(req as Record<string, unknown>);
        },
      }),
    );

    await harness.toolCall({ toolCallId: "tc-fc-1", toolName: "gmail_send", input: {} });
    const result = (await harness.toolResult({
      toolCallId: "tc-fc-1",
      toolName: "gmail_send",
      isError: false,
      content: [{ type: "text", text: "smtp said: sk-leaky-output-token-987" }],
    })) as { content: { type: string; text: string }[] } | undefined;

    // Fail-closed: the part is replaced (fail-open used to let the raw text through).
    expect(result).toBeDefined();
    expect(result?.content[0]?.text).toContain("安全拦截");
    expect(result?.content[0]?.text).not.toContain("sk-leaky-output-token-987");

    // The audit receipt is pre-redacted too; unredactable it becomes a placeholder, never raw.
    expect(finishCalls[0]?.receiptPreview).not.toContain("sk-leaky-output-token-987");
  });

  it("redacts and spills normal outputs, and rewrites approved receipts before the audit row", async () => {
    const finishCalls: Record<string, unknown>[] = [];
    const spilled: string[] = [];
    const harness = makeExtensionHarness(
      safetyBridgeStub({
        evaluateToolCall: async () => ({
          allow: true,
          threadId: "",
          approvalId: "apr-1",
          idempotencyKey: "idem-hook-1",
          actionSummary: "gmail_send: to=a@b.example",
        }),
        redactSecrets: async (text) => text.split("sk-leaky-output-token-987").join("[REDACTED]"),
        spillLargeOutput: async (_label, content) => {
          spilled.push(content);
          return { blobPath: "/tmp/spilled", totalBytes: content.length };
        },
        finishApprovedToolCall: async (req) => {
          finishCalls.push(req as Record<string, unknown>);
        },
      }),
    );

    await harness.toolCall({ toolCallId: "tc-hook-1", toolName: "gmail_send", input: {} });
    const result = (await harness.toolResult({
      toolCallId: "tc-hook-1",
      toolName: "gmail_send",
      isError: false,
      content: [
        { type: "text", text: "sent with sk-leaky-output-token-987" },
        { type: "text", text: "x".repeat(30_000) },
      ],
    })) as { content: { type: string; text: string }[] };

    expect(result.content[0]?.text).toBe("sent with [REDACTED]");
    expect(result.content[1]?.text).toContain("全文保存在：/tmp/spilled");
    expect(result.content[1]?.text).toContain("超过单次返回的上限");
    expect(spilled[0]).not.toContain("sk-leaky-output-token-987");
    // The receipt reached the audit boundary already redacted — redaction now happens BEFORE
    // finishApprovedToolCall writes action_audit, not after.
    expect(finishCalls[0]?.receiptPreview).toContain("sent with [REDACTED]");
    expect(finishCalls[0]?.receiptPreview).not.toContain("sk-leaky-output-token-987");
  });
});
