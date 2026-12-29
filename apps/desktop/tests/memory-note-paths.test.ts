import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths, type JinnPaths } from "../src/main/storage/paths";

/** A topic note is a file in `~/.jinn/memory` and nowhere else, whatever topic is named. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function make(): { store: ConfigStore; paths: JinnPaths } {
  const home = mkdtempSync(join(tmpdir(), "jinn-notes-"));
  dirs.push(home);
  const paths = resolveJinnPaths({ homeDir: home, userDataDir: join(home, "data") });
  const store = new ConfigStore(paths);
  store.ensureInitialized();
  return { store, paths };
}

describe("Topic notes stay inside the memory folder", () => {
  it("a topic that climbs out of the folder names nothing: the main memory and a partner file are not notes", () => {
    const { store, paths } = make();
    writeFileSync(paths.mainMemoryFile, "SENTINEL MEMORY\n");
    const partner = join(paths.homeDir, "partners", "writer.md");
    writeFileSync(partner, "SENTINEL PARTNER\n");

    // Each call either refuses outright or stays inside the notes folder; none reaches the two files.
    const attempt = (work: () => unknown): unknown => {
      try {
        return work();
      } catch {
        return null;
      }
    };
    for (const topic of ["../MEMORY", "../../partners/writer", "../", "./", "..", "MEMORY"]) {
      expect(String(attempt(() => store.readTopicNote(topic)) ?? ""), topic).not.toContain("SENTINEL");
      const written = String(attempt(() => store.writeTopicNote(topic, "overwritten")) ?? "");
      if (written !== "") expect(written.startsWith(`${join(paths.homeDir, "memory")}/`), topic).toBe(true);
      attempt(() => store.deleteTopicNote(topic));
    }
    expect(readFileSync(paths.mainMemoryFile, "utf8")).toBe("SENTINEL MEMORY\n");
    expect(readFileSync(partner, "utf8")).toBe("SENTINEL PARTNER\n");
  });

  it("a system file in the notes folder is not a note: its dot name is refused for reading, writing and deleting", () => {
    const { store, paths } = make();
    mkdirSync(paths.memoryDir, { recursive: true });
    const system = join(paths.memoryDir, ".archive.md");
    writeFileSync(system, "SYSTEM ARCHIVE\n");
    for (const topic of [".archive", " .archive"]) {
      expect(() => store.readTopicNote(topic), topic).toThrow();
      expect(() => store.writeTopicNote(topic, "overwritten"), topic).toThrow();
      expect(() => store.deleteTopicNote(topic), topic).toThrow();
    }
    expect(readFileSync(system, "utf8")).toBe("SYSTEM ARCHIVE\n");
    expect(store.listTopicNotes()).toEqual([]);
    // The note that carries the same name without the dot is the person's own.
    store.writeTopicNote("archive", "my note");
    expect(store.readTopicNote("archive")).toBe("my note");
    expect(readFileSync(system, "utf8")).toBe("SYSTEM ARCHIVE\n");
  });

  it("a note with spaces or Chinese in its topic is found again by that topic, and by nothing else nearby", () => {
    const { store } = make();
    store.writeTopicNote("Q4 规划", "正文");
    expect(store.readTopicNote("Q4 规划")).toBe("正文");
    expect(store.readTopicNote("q4-规划")).toBe("正文");
    expect(store.listTopicNotes().map((note) => note.topic)).toContain("q4-规划");
    expect(store.readTopicNote("Q4 规划 ")).toBe("正文");
    expect(store.deleteTopicNote("Q4 规划")).toBe(true);
    expect(store.readTopicNote("q4-规划")).toBeNull();
  });
});
