import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffPartnerWorkspaceSnapshot, takePartnerWorkspaceSnapshot } from "../src/main/partners/partnerWorkspaceSnapshot";

const roots: string[] = [];
afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "jinn-partner-snapshot-"));
  roots.push(root);
  return root;
}

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: root, encoding: "utf8" }).trim();
}

function gitFixture(): string {
  const root = tempDir();
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "snapshot@example.invalid"]);
  git(root, ["config", "user.name", "Snapshot Test"]);
  writeFileSync(join(root, "tracked.txt"), "base\n");
  mkdirSync(join(root, "nested"));
  writeFileSync(join(root, "nested", "file.txt"), "nested base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "baseline"]);
  return root;
}

describe("partner workspace snapshot", () => {
  it("reports a pre-dirty file only when its fingerprint changes during the job", async () => {
    const root = gitFixture();
    writeFileSync(join(root, "tracked.txt"), "dirty before\n");
    const before = await takePartnerWorkspaceSnapshot(root);
    const unchangedDirty = await diffPartnerWorkspaceSnapshot(before, root);
    expect(unchangedDirty.paths).toEqual([]);
    writeFileSync(join(root, "tracked.txt"), "changed by partner\n");
    const changedDirty = await diffPartnerWorkspaceSnapshot(before, root);
    expect(changedDirty.paths).toEqual(["tracked.txt"]);
  });

  it("reports a pre-existing untracked file removed during the job", async () => {
    const root = gitFixture();
    writeFileSync(join(root, "before-untracked.txt"), "before\n");
    const before = await takePartnerWorkspaceSnapshot(root);
    rmSync(join(root, "before-untracked.txt"));
    expect((await diffPartnerWorkspaceSnapshot(before, root)).paths).toEqual(["before-untracked.txt"]);
  });

  it("includes files committed after the starting HEAD and deleted tracked files", async () => {
    const root = gitFixture();
    const before = await takePartnerWorkspaceSnapshot(root);
    writeFileSync(join(root, "tracked.txt"), "committed during run\n");
    git(root, ["add", "tracked.txt"]);
    git(root, ["commit", "-qm", "during run"]);
    rmSync(join(root, "nested", "file.txt"));
    expect((await diffPartnerWorkspaceSnapshot(before, root)).paths).toEqual(["nested/file.txt", "tracked.txt"]);
  });

  it("reports rename as old and new paths and preserves unusual names", async () => {
    const root = gitFixture();
    const before = await takePartnerWorkspaceSnapshot(root);
    const unusual = "new line\nname [x].txt";
    renameSync(join(root, "nested", "file.txt"), join(root, unusual));
    const result = await diffPartnerWorkspaceSnapshot(before, root);
    expect(result.paths).toEqual(["nested/file.txt", unusual]);
  });

  it("limits git reporting to the requested subdirectory", async () => {
    const root = gitFixture();
    const before = await takePartnerWorkspaceSnapshot(join(root, "nested"));
    writeFileSync(join(root, "tracked.txt"), "outside change\n");
    writeFileSync(join(root, "nested", "inside.txt"), "inside change\n");
    expect((await diffPartnerWorkspaceSnapshot(before, join(root, "nested"))).paths).toEqual(["inside.txt"]);
  });

  it("scans non-git workspaces with a bound and reports incomplete coverage", async () => {
    const root = tempDir();
    for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(root, name), name);
    const before = await takePartnerWorkspaceSnapshot(root, { maxFiles: 2 });
    expect(before.complete).toBe(false);
    writeFileSync(join(root, "a.txt"), "changed");
    rmSync(join(root, "b.txt"), { force: true });
    const result = await diffPartnerWorkspaceSnapshot(before, root, { maxFiles: 2 });
    expect(result.incomplete).toBe(true);
    expect(result.paths).toContain("a.txt");
  });

  it("does not infer additions or deletions from files omitted by an incomplete scan", async () => {
    const root = tempDir();
    for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(root, name), name);
    const before = await takePartnerWorkspaceSnapshot(root, { maxFiles: 2 });
    rmSync(join(root, "a.txt"));
    const after = await diffPartnerWorkspaceSnapshot(before, root, { maxFiles: 2 });
    expect(after.paths).toEqual([]);
    expect(after.incomplete).toBe(true);
  });

  it("records symlink changes without following their targets", async () => {
    const root = tempDir();
    const outside = tempDir();
    writeFileSync(join(outside, "secret.txt"), "outside");
    symlinkSync(outside, join(root, "link"), "dir");
    const before = await takePartnerWorkspaceSnapshot(root);
    rmSync(join(root, "link"));
    writeFileSync(join(outside, "secret.txt"), "changed outside");
    const result = await diffPartnerWorkspaceSnapshot(before, root);
    expect(result.paths).toEqual(["link"]);
    expect(result.paths).not.toContain("link/secret.txt");
  });

  it("returns only confirmed paths when Git stops working after the baseline", async () => {
    const root = gitFixture();
    writeFileSync(join(root, "tracked.txt"), "dirty before\n");
    const before = await takePartnerWorkspaceSnapshot(root);
    rmSync(join(root, ".git"), { recursive: true, force: true });
    const result = await diffPartnerWorkspaceSnapshot(before, root);
    expect(result.paths).toEqual([]);
    expect(result.incomplete).toBe(true);
  });

  it("returns a visible incomplete result when the workspace cannot be scanned", async () => {
    const result = await takePartnerWorkspaceSnapshot(join(tempDir(), "missing"));
    expect(result.complete).toBe(false);
    expect(result.note).toContain("无法读取");
  });
});
