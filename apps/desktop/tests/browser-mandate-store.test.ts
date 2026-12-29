import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserMandateStore } from "../src/main/storage/browserMandateStore";

const tempDirs: string[] = [];
const PROFILE = "profile-1";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function newStore(): BrowserMandateStore {
  return new BrowserMandateStore(join(tempDir("jinn-mandate-"), "browser-mandates.json"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("A task mandate", () => {
  it("covers the sites and kinds that were delegated, and never a checkpoint", () => {
    const store = newStore();
    const granted = store.grant({
      threadId: "thr-1", scopeId: "task:task-1",
      profileId: PROFILE,
      sites: ["www.notion.so", "linkedin.com", "https://jobs.example.com/apply"],
      categories: ["send", "authorize", "purchase", "delete", "publish", "share", "scripts"],
    });
    expect(granted).toHaveLength(1);
    expect(granted[0]).toMatchObject({
      threadId: "thr-1",
      profileId: PROFILE,
      sites: ["notion.so", "linkedin.com", "jobs.example.com"],
      categories: ["send", "authorize"],
    });

    expect(store.has("thr-1", { profileId: PROFILE, site: "notion.so", category: "send" }, "task:task-1")).toBe(true);
    expect(store.has("thr-1", { profileId: PROFILE, site: "linkedin.com", category: "authorize" }, "task:task-1")).toBe(true);
    for (const category of ["purchase", "delete", "publish", "share", "scripts"]) {
      expect(store.has("thr-1", { profileId: PROFILE, site: "notion.so", category }, "task:task-1")).toBe(false);
    }
    expect(store.has("thr-1", { profileId: PROFILE, site: "other.example", category: "send" }, "task:task-1")).toBe(false);
    expect(store.has("thr-2", { profileId: PROFILE, site: "notion.so", category: "send" }, "task:task-1")).toBe(false);
    expect(store.has("thr-1", { profileId: "profile-2", site: "notion.so", category: "send" }, "task:task-1")).toBe(false);
  });

  it("stores nothing when only checkpoints are asked for", () => {
    const store = newStore();
    expect(store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["bank.example"], categories: ["purchase", "delete"] })).toEqual([]);
    expect(store.list()).toEqual([]);
  });

  it("keeps each decision to the sites and kinds it was given: two grants never make a third permission", () => {
    const store = newStore();
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["notion.so"], categories: ["send"] });
    const after = store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["linkedin.com"], categories: ["authorize"] });
    expect(after).toHaveLength(2);

    // Each decision holds on its own.
    expect(store.has("thr-1", { profileId: PROFILE, site: "notion.so", category: "send" }, "task:task-1")).toBe(true);
    expect(store.has("thr-1", { profileId: PROFILE, site: "linkedin.com", category: "authorize" }, "task:task-1")).toBe(true);
    // The two combinations nobody approved.
    expect(store.has("thr-1", { profileId: PROFILE, site: "linkedin.com", category: "send" }, "task:task-1")).toBe(false);
    expect(store.has("thr-1", { profileId: PROFILE, site: "notion.so", category: "authorize" }, "task:task-1")).toBe(false);

    // Same conversation under another identity is a new decision, not the same mandate.
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: "profile-2", sites: ["notion.so"], categories: ["send"] });
    expect(store.list("thr-1")).toHaveLength(3);

    const expired = newStore();
    expired.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["notion.so"], categories: ["send"], ttlMs: -1 });
    expect(expired.has("thr-1", { profileId: PROFILE, site: "notion.so", category: "send" }, "task:task-1")).toBe(false);
    expect(expired.list("thr-1")).toEqual([]);
  });

  it("renews only the decision that was given again, and leaves the expiry of the others alone", () => {
    const store = newStore();
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["a.example"], categories: ["send"], ttlMs: 60_000 });
    const first = store.list("thr-1")[0]!;

    // A different decision neither widens nor renews the first one.
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["b.example"], categories: ["send"], ttlMs: 3_600_000 });
    expect(store.list("thr-1")).toHaveLength(2);
    expect(store.list("thr-1").find((mandate) => mandate.sites.includes("a.example"))!.expiresAt).toBe(first.expiresAt);

    // The same decision again extends that one and adds nothing.
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["a.example"], categories: ["send"], ttlMs: 7_200_000 });
    const renewed = store.list("thr-1");
    expect(renewed).toHaveLength(2);
    expect(Date.parse(renewed.find((mandate) => mandate.sites.includes("a.example"))!.expiresAt)).toBeGreaterThan(
      Date.parse(first.expiresAt),
    );
  });

  it("takes a site back from every decision of the conversation that holds it", () => {
    const store = newStore();
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["a.example"], categories: ["send"] });
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["a.example", "b.example"], categories: ["authorize"] });
    const kept = store.revoke("thr-1", "a.example");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.sites).toEqual(["b.example"]);
    expect(store.has("thr-1", { profileId: PROFILE, site: "a.example", category: "send" }, "task:task-1")).toBe(false);
    expect(store.has("thr-1", { profileId: PROFILE, site: "a.example", category: "authorize" }, "task:task-1")).toBe(false);
  });

  it("can be taken back by site or by conversation, and reads a corrupt file as empty", () => {
    const dir = tempDir("jinn-mandate-");
    const file = join(dir, "browser-mandates.json");
    const store = new BrowserMandateStore(file);
    store.grant({ threadId: "thr-1", scopeId: "task:task-1", profileId: PROFILE, sites: ["a.example", "b.example"], categories: ["send"] });
    const kept = store.revoke("thr-1", "a.example");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.sites).toEqual(["b.example"]);
    expect(store.revoke("thr-1")).toEqual([]);

    writeFileSync(file, "{not json");
    expect(store.list()).toEqual([]);
  });

  it("never transfers grants between tasks or runs in the same conversation and revokes precisely", () => {
    const store = newStore();
    const input = { threadId: "thr-1", profileId: PROFILE, sites: ["a.example"], categories: ["send"] };
    const step = { profileId: PROFILE, site: "a.example", category: "send" };
    store.grant({ ...input, scopeId: "task:task-a:r1" });
    expect(store.has("thr-1", step, "task:task-a:r1")).toBe(true);
    for (const scope of [undefined, "task:task-a:r2", "task:task-b:r1", "run:run-1"]) expect(store.has("thr-1", step, scope)).toBe(false);
    store.grant({ ...input, scopeId: "task:task-b:r1" });
    store.grant({ ...input, scopeId: "run:run-1" });
    store.revoke("thr-1", "a.example", "task:task-a:r1", PROFILE);
    expect(store.has("thr-1", step, "task:task-b:r1")).toBe(true);
    store.discardPriorRunScopes();
    expect(store.has("thr-1", step, "run:run-1")).toBe(false);
    store.revokeTask("task-b");
    expect(store.list()).toEqual([]);
  });

  it("does not migrate the old conversation-only version 3 grants or extend a malformed expiry", () => {
    const file = join(tempDir("jinn-mandate-"), "browser-mandates.json");
    const mandate = { threadId: "thr-1", profileId: PROFILE, sites: ["a.example"], categories: ["send"],
      createdAt: "2026-12-01T00:00:00Z", expiresAt: "2999-01-01T00:00:00Z" };
    writeFileSync(file, JSON.stringify({ schemaVersion: 3, mandates: [mandate] }));
    const store = new BrowserMandateStore(file);
    expect(store.list()).toEqual([]);
    writeFileSync(file, JSON.stringify({ schemaVersion: 4, mandates: [{ ...mandate, scopeId: "task:task-1", expiresAt: null }] }));
    expect(store.list()).toEqual([]);
  });

  it("ignores an older-version file: a delegation before identity binding is a new decision", () => {
    const dir = tempDir("jinn-mandate-");
    const file = join(dir, "browser-mandates.json");
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, mandates: [{ threadId: "thr-1", site: "notion.so", category: "send" }] }),
    );
    expect(new BrowserMandateStore(file).list()).toEqual([]);
  });

  it("ignores a version-2 file: its records merged separate decisions into combinations nobody gave", () => {
    const dir = tempDir("jinn-mandate-");
    const file = join(dir, "browser-mandates.json");
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 2,
        mandates: [
          {
            threadId: "thr-1",
            profileId: PROFILE,
            sites: ["notion.so", "linkedin.com"],
            categories: ["send", "authorize"],
            createdAt: "2026-12-01T00:00:00.000Z",
            expiresAt: "2999-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const store = new BrowserMandateStore(file);
    expect(store.list()).toEqual([]);
    expect(store.has("thr-1", { profileId: PROFILE, site: "linkedin.com", category: "send" }, "task:task-1")).toBe(false);
  });
});
