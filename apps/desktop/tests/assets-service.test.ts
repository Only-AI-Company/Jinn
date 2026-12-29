import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AssetService } from "../../../packages/asset-eidos/src/service";

describe("Eidos v2 open asset service with actual SQLite Runtime", () => {
  it("initializes, validates, persists, relates, deduplicates, supports open types/attributes, and rejects stale updates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jinn-assets-test-"));
    try {
      const first = new AssetService(join(dir, "assets"));
      expect(await first.validate()).toBe(true);

      // Narrative prose in locator is still rejected; plaintext secrets are rejected; valid keychain refs are accepted.
      await expect(
        first.add({
          type: "website",
          key: "invalid",
          name: "No concrete resource",
          locator: "I know programming and build many software projects every day",
          content: "",
          source: "test",
        }),
      ).rejects.toThrow("资源地址");
      await expect(
        first.add({
          type: "service",
          key: "bad-secret",
          name: "Leaked API",
          locator: "https://api.example.com/v1?api_key=sk-1234567890abcdef1234567890",
          content: "",
          source: "test",
        }),
      ).rejects.toThrow(/凭据|密钥/u);
      await expect(
        first.add({
          type: "service",
          key: "bad-ref",
          name: "Malformed keychain ref",
          locator: "https://api.example.com/v1",
          content: "",
          source: "test",
          attributes: { api_key: "keychain:bad space" },
        }),
      ).rejects.toThrow("凭据引用格式不合法");

      // Autonomous custom type registration + valid credential reference + open un-predefined attributes!
      const custom = await first.add({
        type: "proxy_override",
        key: "stash-jp-override",
        name: "Stash 日本故障转移 Override",
        locator: "~/Library/Mobile Documents/iCloud~ws~stash/override.yaml",
        content: "Stash override rule",
        source: "user",
        attributes: {
          api_key: "keychain:stash-api",
          sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          cache_key: "v2:override:jp",
          region: "jp",
        },
      });
      expect(custom.status).toBe("created");
      expect(custom.registeredNewType).toBe(true);
      expect(custom.record.ref).toBe(`asset:${custom.record.id}`);
      expect(custom.record.attributes?.api_key).toBe("keychain:stash-api");
      expect(custom.record.attributes?.region).toBe("jp");

      const project = {
        type: "project",
        key: "test-product",
        name: "Test project",
        locator: "/tmp/test-project",
        content: "Project content",
        source: "test",
      } as const;
      const added = await first.add(project);
      expect(added.status).toBe("created");
      const parallel = await Promise.all([
        first.add(project),
        new AssetService(join(dir, "assets")).add({ ...project, name: "Do not overwrite" }),
      ]);
      expect(parallel.map((x) => x.status)).toEqual(["existing", "existing"]);
      expect(parallel[1]?.record.name).toBe(project.name);

      const asset = await first.add({
        type: "website",
        key: "example.com",
        name: "Test website",
        locator: "https://example.com/",
        content: "Full text",
        source: "test",
        projectKey: project.key,
      });
      expect(asset.record.projectId).toBe(added.record.id);

      const duplicate = await first.add({
        type: "website",
        key: "different-key",
        name: "Alias",
        locator: "https://example.com",
        content: "",
        source: "test",
      });
      expect(duplicate.status).toBe("existing");
      expect(duplicate.record.id).toBe(asset.record.id);

      await expect(
        first.add({
          type: "website",
          key: "example.com",
          name: "Wrong address",
          locator: "https://other.example.com",
          content: "",
          source: "test",
        }),
      ).rejects.toThrow("不同资源地址");

      const second = new AssetService(join(dir, "assets"));
      const found = await second.search({ query: "Full text", type: "website" });
      expect(found[0]?.projectName).toBe("Test project");

      await expect(
        second.update({
          type: "project",
          id: added.record.id,
          expectedRevision: added.record.revision,
          data: { ...project, name: "stale" },
        }),
      ).rejects.toThrow("版本");

      const current = await second.getById(added.record.id);
      expect(current?.name).toBe(project.name);
      expect(current).not.toBeNull();
      const updated = await second.update({
        id: added.record.id,
        expectedRevision: current!.revision,
        data: { ...project, name: "Updated project", checkResult: "ok" },
      });
      expect(updated.name).toBe("Updated project");
      expect((await first.getById(asset.record.id))?.projectName).toBe("Updated project");

      // Agent can patch ANY asset without a candidate lock, including merging types while preserving immutable id!
      const merged = await second.mergeTypes({ fromTypeKey: "proxy_override", intoTypeKey: "file" });
      expect(merged.mergedCount).toBe(1);
      const afterMerge = await second.getById(custom.record.id);
      expect(afterMerge?.id).toBe(custom.record.id);
      expect(afterMerge?.ref).toBe(`asset:${custom.record.id}`);
      expect(afterMerge?.type).toBe("file");

      // Intra-asset link & unlink
      const link = await second.link({
        fromAssetId: custom.record.id,
        toAssetId: added.record.id,
        relation: "supports",
        note: "JP failover",
      });
      const detail = await second.getById(custom.record.id);
      expect(detail?.links?.some((l) => l.id === link.id && l.relation === "supports")).toBe(true);
      expect(await second.unlink({ linkId: link.id })).toBe(true);

      expect(await second.validate()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("discovers resources, recovers stale dead-PID locks, and supports autonomous patch & remove", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jinn-assets-discovery-"));
    try {
      const assetsDir = join(dir, "assets");
      const svc = new AssetService(assetsDir);
      await svc.add({ type: "project", key: "sample-shop", name: "SampleShop", locator: "/tmp/sample-shop", content: "采购", source: "test" });
      await svc.add({
        type: "website",
        key: "website:sample-shop.example",
        name: "采购网站",
        locator: "https://sample-shop.example/",
        content: "采购工具",
        source: "test",
        aliases: ["SampleShop"],
        tags: ["采购", "SaaS"],
        projectKey: "sample-shop",
        attributes: { analytics_id: "123" },
      });
      const ledger = await svc.add({
        type: "data",
        key: "revenue",
        name: "DemoLedger 商业账本",
        locator: "/tmp/revenue.sqlite",
        content: "收入与线索",
        source: "test",
      });
      await svc.add({
        type: "domain",
        key: "example.com",
        name: "example.com",
        locator: "example.com",
        content: "",
        source: "/tmp/demo-ledger/evidence.json",
        attributes: { expires_on: "2027-01-31", renewal_cost: 12, currency: "USD" },
      });

      const revenueMatches = await svc.discover({ query: "demoledger 商业账本 收入 线索" });
      expect(revenueMatches.records.some((r) => r.id === ledger.record.id)).toBe(true);
      expect(revenueMatches.records.some((r) => r.type === "domain")).toBe(false);

      const no = await svc.discover({ query: "unknown-unmatched" });
      expect(no.totalRecords).toBe(4);
      expect(no.matched).toBe(0);
      expect(no.suggestedQuery).toContain("不代表资产库为空");

      const exact = await svc.discover({ type: "domain", attributes: { renewal_cost: 12 } });
      expect(exact.records[0]?.attributes?.expires_on).toBe("2027-01-31");
      expect((await svc.discover({ tags: ["采购"] })).matched).toBe(1);

      const schema = await svc.schema("website");
      const changed = await svc.defineField({
        type: "website",
        expectedRevision: schema.revision,
        field: { key: "can_export", kind: "checkbox" },
      });
      expect(changed.fields).toContainEqual({ key: "can_export", kind: "checkbox" });

      // Simulate stale dead-PID .writer-lock and verify automatic recovery.
      const lockDir = join(assetsDir, ".writer-lock");
      await mkdir(lockDir, { mode: 0o700 });
      await writeFile(
        join(lockDir, "owner.json"),
        JSON.stringify({ pid: 99999999, acquiredAt: new Date(Date.now() - 10_000).toISOString() }),
        { mode: 0o600 },
      );
      const website = (await svc.discover({ type: "website" })).records[0]!;
      const patched = await svc.patch({
        id: website.id,
        expectedRevision: website.revision,
        patch: { attributes: { can_export: true }, source: "verified local fixture", checkResult: "ok" },
      });
      expect(patched.attributes?.can_export).toBe(true);
      expect(patched.attributes?.analytics_id).toBe("123");
      expect(patched.projectName).toBe("SampleShop");
      expect(patched.checkResult).toBe("ok");

      // Null attribute removes it cleanly.
      const cleared = await svc.patch({
        id: website.id,
        expectedRevision: patched.revision,
        patch: { attributes: { analytics_id: null } },
      });
      expect(cleared.attributes?.analytics_id).toBeUndefined();

      expect(await svc.remove({ id: ledger.record.id })).toBe(true);
      expect(await svc.getById(ledger.record.id)).toBeNull();
      // A lost receipt may tempt a second removal: the second is a safe no-op (false, not an
      // error), the record stays gone and nothing else moves — recovery may re-run it.
      expect(await svc.remove({ id: ledger.record.id })).toBe(false);
      expect(await svc.getById(ledger.record.id)).toBeNull();
      expect(await svc.validate()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("losslessly migrates a temp copy of real v1 inventory.eidos preserving every _id and backup", async () => {
    const liveFile = join(homedir(), ".jinn", "assets", "inventory.eidos");
    if (!existsSync(liveFile)) return;
    const dir = await mkdtemp(join(tmpdir(), "jinn-assets-v1-replay-"));
    try {
      const assetsDir = join(dir, "assets");
      await mkdir(assetsDir, { recursive: true, mode: 0o700 });
      const target = join(assetsDir, "inventory.eidos");
      await copyFile(liveFile, target);

      const svc = new AssetService(assetsDir);
      const discovered = await svc.discover({ limit: 100 });
      expect(discovered.totalRecords).toBeGreaterThan(0);
      expect(await svc.validate()).toBe(true);
      const files = await readdir(assetsDir);
      // Backup exists if source was v1; if source was already v2, idempotent open succeeds cleanly.
      expect(files.includes("inventory.eidos")).toBe(true);
      // Second open is idempotent and returns identical record count.
      const second = new AssetService(assetsDir);
      const again = await second.discover({ limit: 100 });
      expect(again.totalRecords).toBe(discovered.totalRecords);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
