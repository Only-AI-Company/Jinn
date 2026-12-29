import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readKnowledge, writeKnowledge } from "../src/main/memory/knowledgeLibrary";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";

const cleanupDirs: string[] = [];
let rig: LiveHostRig | null = null;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 P1: Inbox -> Task structured conversion & Knowledge redaction write-back guard", () => {
  it("converts an Inbox item into a structured Task with {{inbox:<id>}} provenance, marks processed, and enforces owner gating", async () => {
    rig = await bootLiveHost();
    const thread = await rig.sessionHost.createThread({ title: "收件箱转化测试" });
    const goal = await rig.bridge.goals.upsert({ title: "客户跟进", objective: "及时回复询盘", threadId: thread.id });

    const ingested = await rig.bridge.inbox.ingest({
      sourceExtensionId: "ext:pi-ext-gmail",
      externalId: "msg-quote-1",
      title: "Acme 询盘：Q2 采购报价",
      parts: [
        { kind: "text", text: "对方希望本周五前收到 5000 件 SKU-A 的 FOB 报价单。" },
        { kind: "url", url: "https://mail.google.com/mail/u/0/#inbox/msg-quote-1", title: "原邮件" },
      ],
      snapshotText: "对方希望本周五前收到 5000 件 SKU-A 的 FOB 报价单。",
    });
    expect(ingested.item.status).toBe("unread");

    // Register boss and worker sessions to verify HostBridge gate on inbox.convertToTask.
    const bossPolicy = createSessionToolPolicy({ role: "boss", interactive: true, hasWorkspace: true });
    const workerPolicy = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: true });
    const sessionThreads = (rig.sessionHost as unknown as {
      sessionThreads: {
        register: (
          sessionId: string,
          threadId: string,
          sessionFile?: string | null,
          roots?: readonly string[],
          access?: {
            role: "boss" | "worker";
            interactive: boolean;
            canReadPromptContext: boolean;
            isToolAllowed: (name: string) => boolean;
          },
        ) => void;
      };
    }).sessionThreads;
    sessionThreads.register("ses-boss-inb", thread.id, thread.piSessionPath, [rig.paths.homeDir], {
      role: "boss",
      interactive: true,
      canReadPromptContext: true,
      isToolAllowed: bossPolicy.isAllowed,
    });
    sessionThreads.register("ses-worker-inb", thread.id, undefined, [rig.paths.homeDir], {
      role: "worker",
      interactive: false,
      canReadPromptContext: false,
      isToolAllowed: workerPolicy.isAllowed,
    });

    // Worker is refused by HostBridge.
    await expect(
      rig.bridge.inbox.convertToTask!({ itemId: ingested.item.id, goalId: goal.id }, "ses-worker-inb"),
    ).rejects.toThrow(/无权/);

    // Boss converts Inbox item -> Task with provenance and marks Inbox item processed.
    const converted = await rig.bridge.inbox.convertToTask!(
      {
        itemId: ingested.item.id,
        goalId: goal.id,
        priority: 1,
        threadId: thread.id,
      },
      "ses-boss-inb",
    );
    expect(converted.task).toMatchObject({
      title: "Acme 询盘：Q2 采购报价",
      goalId: goal.id,
      threadId: thread.id,
      priority: 1,
      status: "pending",
    });
    expect(converted.task.description).toContain(`{{inbox:${ingested.item.id}}}`);
    expect(converted.task.description).toContain("5000 件 SKU-A");
    expect(converted.task.nextAction).toContain(`{{inbox:${ingested.item.id}}}`);
    expect(converted.item.status).toBe("processed");
    expect(converted.item.threadId).toBe(thread.id);

    // Custom description still preserves {{inbox:<id>}} provenance, and markProcessed: false keeps unread.
    const second = await rig.bridge.inbox.ingest({
      sourceExtensionId: "manual",
      externalId: null,
      title: "核对发货清单",
      parts: [{ kind: "text", text: "确认批次号" }],
    });
    const convertedSecond = await rig.bridge.inbox.convertToTask!(
      {
        itemId: second.item.id,
        description: "自定义任务描述",
        markProcessed: false,
      },
      "ses-boss-inb",
    );
    expect(convertedSecond.task.description).toContain("自定义任务描述");
    expect(convertedSecond.task.description).toContain(`{{inbox:${second.item.id}}}`);
    expect(convertedSecond.item.status).toBe("unread");

    // Non-existent item fails cleanly without creating a task.
    await expect(
      rig.bridge.inbox.convertToTask!({ itemId: "inb-missing" }, "ses-boss-inb"),
    ).rejects.toThrow(/未找到收件箱条目/);
  }, 20_000);

  it("writeKnowledge refuses writing back redacted placeholders from knowledge_read while allowing literal docs and normal edits", async () => {
    const root = tempDir("jinn-p1-knowledge-guard-");
    const library = join(root, "library");
    mkdirSync(join(library, "configs"), { recursive: true });

    const realSecret = "sk-proj-realSecretValue1234567890abcdef";
    const configPath = join(library, "configs", "gateway.env");
    const originalRaw = `GATEWAY_HOST=api.example.com\nAPI_KEY=${realSecret}\n`;
    writeFileSync(configPath, originalRaw, "utf8");

    // 1. knowledge_read masks the secret into an ID-mapped placeholder.
    const readPage = await readKnowledge([library], `file:${configPath}`);
    expect(readPage.content).not.toContain(realSecret);
    expect(readPage.content).toContain("[REDACTED:");

    // 2. Writing the redacted content back (even with valid expectedRevision) MUST be refused and leave disk intact.
    expect(() =>
      writeKnowledge([library], {
        relativePath: "configs/gateway.env",
        content: `${readPage.content}\n# agent comment\n`,
        expectedRevision: readPage.revision,
      }),
    ).toThrow(/脱敏占位符/);
    expect(readFileSync(configPath, "utf8")).toBe(originalRaw);

    // 3. Generic [REDACTED] introduced into a secret-bearing file is also refused.
    expect(() =>
      writeKnowledge([library], {
        relativePath: "configs/gateway.env",
        content: "GATEWAY_HOST=api.example.com\nAPI_KEY=[REDACTED]\n",
      }),
    ).toThrow(/脱敏占位符/);
    expect(readFileSync(configPath, "utf8")).toBe(originalRaw);

    // 4. Creating a brand-new file with an ID-mapped placeholder copied from tool output is refused.
    expect(() =>
      writeKnowledge([library], {
        relativePath: "configs/copy.env",
        content: readPage.content,
      }),
    ).toThrow(/脱敏占位符/);

    // 5. Updating a normal documentation file that legitimately discusses literal [REDACTED] still works.
    const docPath = join(library, "docs-redaction.md");
    writeFileSync(docPath, "# 脱敏规范\n\n系统使用 [REDACTED] 表示已隐藏内容。\n", "utf8");
    const updated = writeKnowledge([library], {
      relativePath: "docs-redaction.md",
      content: "# 脱敏规范\n\n系统使用 [REDACTED] 表示已隐藏内容，v2 补充说明。\n",
    });
    expect(updated.created).toBe(false);
    expect(readFileSync(docPath, "utf8")).toContain("v2 补充说明");
  });
});
