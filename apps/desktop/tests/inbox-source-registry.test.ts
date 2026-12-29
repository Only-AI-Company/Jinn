import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { InboxSourceRegistration } from "@shared/hostBridge";
import { FileInboxSourceMemory, InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-inbox-sources-"));
  dirs.push(dir);
  return join(dir, "inbox-sources.json");
}

function gmailSource(name = "Gmail"): InboxSourceRegistration {
  return {
    id: "gmail",
    name,
    description: "通过独立 Gmail 插件增量拉取邮件",
    extensionId: "@jinn/pi-ext-gmail",
    getStatus: async () => ({
      connected: true,
      accountSummary: "demo@example.com",
      lastSyncAt: null,
      errorMessage: null,
    }),
    syncNow: async () => ({ ingestedCount: 0, deduplicatedCount: 0, summary: "" }),
  };
}

describe("inbox channels outlive their package", () => {
  it("keeps a registered source visible — dormant — after the package is switched off, and across a restart", async () => {
    const file = tempFile();
    const first = new InboxSourceRegistry(new FileInboxSourceMemory(file));
    first.register(gmailSource());

    const live = await first.listStatuses();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      id: "gmail",
      name: "Gmail",
      extensionId: "@jinn/pi-ext-gmail",
      sourceExtensionId: "ext:pi-ext-gmail",
      connected: true,
      available: true,
    });

    // The extension manager clears the registry before a reload; the declaration is not the live set.
    first.clear();
    const dormant = await first.listStatuses();
    expect(dormant).toHaveLength(1);
    expect(dormant[0]).toMatchObject({
      id: "gmail",
      name: "Gmail",
      available: false,
      connected: false,
      accountSummary: null,
      connectFields: [],
    });

    // A new launch reads the same file: the channel is still there to be switched back on.
    const next = new InboxSourceRegistry(new FileInboxSourceMemory(file));
    expect((await next.listStatuses())[0]).toMatchObject({ id: "gmail", available: false });

    // Registering again makes it live, and a changed declaration replaces what was remembered.
    next.register(gmailSource("Gmail 邮件"));
    const liveAgain = await next.listStatuses();
    expect(liveAgain[0]).toMatchObject({ name: "Gmail 邮件", available: true, connected: true });
    const stored = JSON.parse(readFileSync(file, "utf8")) as { sources: { name: string }[] };
    expect(stored.sources[0]?.name).toBe("Gmail 邮件");
  });

  it("treats an unreadable remembered list as a cache: the next registration rebuilds it", async () => {
    const file = tempFile();
    writeFileSync(file, "{ this is not json", "utf8");
    const memory = new FileInboxSourceMemory(file);
    expect(memory.read()).toEqual([]);

    const registry = new InboxSourceRegistry(memory);
    registry.register(gmailSource());
    expect((await registry.listStatuses())[0]).toMatchObject({ id: "gmail", available: true });
    const stored = JSON.parse(readFileSync(file, "utf8")) as { sources: { id: string }[] };
    expect(stored.sources.map((source) => source.id)).toEqual(["gmail"]);
  });
});
