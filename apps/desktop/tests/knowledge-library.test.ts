import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  archiveKnowledge,
  importKnowledge,
  readKnowledge,
  scanKnowledge,
  writeKnowledge,
} from "../src/main/memory/knowledgeLibrary";
import { MemorySearchIndex } from "../src/main/memory/memorySearchIndex";
import { validateUiConfigPatch } from "../src/main/safety/toolGrants";

describe("KnowledgeLibrary 5-stage pipeline", () => {
  it("registers all allowed file types (md, json, stoverride, binary, large) with format & parseStatus while refusing symlinks and out-of-root refs", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-knowledge-"));
    try {
      const library = join(root, "library");
      mkdirSync(join(library, "nested"), { recursive: true });
      const doc = join(library, "nested", "profile.md");
      const override = join(library, "stash-jp.stoverride");
      const jsonFile = join(library, "artifact.json");
      const largeFile = join(library, "large.md");
      const binFile = join(library, "diagram.png");
      const outside = join(root, "outside.md");
      writeFileSync(doc, "reference evidence");
      writeFileSync(override, "name: JP Fallback\nproxy-groups:\n  - name: JP\n");
      writeFileSync(jsonFile, '{"env":"prod"}');
      writeFileSync(largeFile, "a".repeat(512 * 1024 + 1));
      writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
      writeFileSync(outside, "not registered");
      symlinkSync(outside, join(library, "link.md"));

      const scan = scanKnowledge([library, join(root, "missing")]);
      const byTitle = new Map(scan.documents.map((d) => [d.title, d]));
      expect(byTitle.get("nested/profile.md")).toMatchObject({ format: "markdown", parseStatus: "indexed" });
      expect(byTitle.get("stash-jp.stoverride")).toMatchObject({ format: "config", parseStatus: "indexed" });
      expect(byTitle.get("artifact.json")).toMatchObject({ format: "config", parseStatus: "indexed" });
      expect(byTitle.get("large.md")).toMatchObject({ format: "markdown", parseStatus: "on_demand" });
      expect(byTitle.get("diagram.png")).toMatchObject({ format: "binary", parseStatus: "unsupported" });
      // Only the symlink was omitted; all 5 real files were registered!
      expect(scan.omitted).toBe(1);
      expect(scan.complete).toBe(false);
      expect(scan.unavailableRoots).toEqual([join(root, "missing")]);

      expect((await readKnowledge([library], "file:" + doc)).content).toBe("reference evidence");
      expect((await readKnowledge([library], "file:" + override)).content).toContain("JP Fallback");
      // Unsupported binaries remain registered and return an actionable error if direct text reading is attempted.
      await expect(readKnowledge([library], "file:" + binFile)).rejects.toThrow(/暂不支持直接正文解析/);
      for (const ref of ["file:" + outside, "file:" + join(library, "link.md")]) {
        await expect(readKnowledge([library], ref)).rejects.toThrow();
      }
      await expect(readKnowledge([], "file:" + doc)).rejects.toThrow();
      expect(scanKnowledge([homedir()]).complete).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads bounded Unicode pages, detects changes, and updates list revision when sources change", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-knowledge-pages-"));
    try {
      const path = join(root, "long.md");
      const ref = "file:" + path;
      const body = "知识🧪".repeat(2500);
      writeFileSync(path, body);
      const firstList = scanKnowledge([root]);
      let page = await readKnowledge([root], ref);
      const first = page;
      let reconstructed = page.content;
      while (page.nextOffset !== null) {
        expect(Buffer.byteLength(page.content)).toBeLessThan(6500);
        page = await readKnowledge([root], ref, page.nextOffset, page.revision);
        reconstructed += page.content;
      }
      expect(reconstructed).toBe(body);
      await expect(readKnowledge([root], ref, first.nextOffset!)).rejects.toThrow(/变化/);
      writeFileSync(path, body + "更正");
      await expect(readKnowledge([root], ref, first.nextOffset!, first.revision)).rejects.toThrow(/变化/);
      expect(scanKnowledge([root]).revision).not.toBe(firstList.revision);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports writeKnowledge, importKnowledge (with SHA-256), archiveKnowledge, and FTS5 indexing of configs + binary metadata", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-knowledge-lifecycle-"));
    try {
      const library = join(root, "library");
      const inboxDir = join(root, "inbox");
      mkdirSync(library, { recursive: true });
      mkdirSync(inboxDir, { recursive: true });

      // 1. writeKnowledge creates & updates with optimistic revision check
      const created = writeKnowledge([library], {
        relativePath: "guides/stash-manual.md",
        content: "# Stash 日本故障转移手册\n\n核心配置见 jp-failover.stoverride。",
      });
      expect(created.created).toBe(true);
      expect(created.format).toBe("markdown");
      await expect(
        async () =>
          writeKnowledge([library], {
            relativePath: "guides/stash-manual.md",
            content: "conflict",
            expectedRevision: "wrong-rev",
          }),
      ).rejects.toThrow(/revision/);
      const updated = writeKnowledge([library], {
        relativePath: "guides/stash-manual.md",
        content: "# Stash 日本故障转移手册\n\n核心配置见 jp-failover.stoverride（v2）。",
        expectedRevision: created.revision,
      });
      expect(updated.created).toBe(false);

      // 2. importKnowledge copies .stoverride and binary with SHA-256 verification
      const srcOverride = join(inboxDir, "jp-failover.stoverride");
      writeFileSync(srcOverride, "name: Stash Japan Failover\nurl-test: https://cp.cloudflare.com\n");
      const imported = importKnowledge([library], { sourcePath: srcOverride });
      expect(imported.format).toBe("config");
      expect(imported.parseStatus).toBe("indexed");
      expect(readFileSync(imported.path, "utf8")).toContain("Stash Japan Failover");

      const srcBin = join(inboxDir, "architecture-blueprint.png");
      writeFileSync(srcBin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
      const importedBin = importKnowledge([library], { sourcePath: srcBin });
      expect(importedBin.format).toBe("binary");
      expect(importedBin.parseStatus).toBe("unsupported");

      // 3. FTS5 indexes BOTH .stoverride content AND unsupported binary filename/metadata
      const index = new MemorySearchIndex({
        databaseFile: join(root, "memory-index.sqlite"),
        mainMemoryFile: join(root, "MEMORY.md"),
        memoryDir: join(root, "memory"),
        skillsDir: join(root, "skills"),
        collectKnowledge: () => scanKnowledge([library]).documents,
      });
      try {
        const overrideHits = await index.search("Stash Japan Failover", 8, "knowledge");
        expect(overrideHits.some((h) => h.ref === imported.ref)).toBe(true);

        const binHits = await index.search("architecture blueprint", 8, "knowledge");
        expect(binHits.some((h) => h.ref === importedBin.ref)).toBe(true);
      } finally {
        index.close();
      }

      // 4. archiveKnowledge moves file reversibly into .archive/ and removes from active scans
      const archived = archiveKnowledge([library], { ref: imported.ref });
      expect(archived.recoverable).toBe(true);
      expect(existsSync(archived.archivedToPath)).toBe(true);
      expect(existsSync(imported.path)).toBe(false);
      expect(scanKnowledge([library]).documents.some((d) => d.ref === imported.ref)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts bounded owner UI registrations, rejects malformed paths", () => {
    expect(() => validateUiConfigPatch({ knowledgeRoots: ["/tmp/knowledge"] })).not.toThrow();
    expect(() => validateUiConfigPatch({ knowledgeRoots: ["relative"] })).toThrow();
    expect(() => validateUiConfigPatch({ knowledgeRoots: "/tmp/knowledge" })).toThrow();
    expect(() => validateUiConfigPatch({ knowledgeRoots: Array(17).fill("/tmp/knowledge") })).toThrow();
  });
});
