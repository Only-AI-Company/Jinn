import { describe, expect, it } from "vitest";
import { buildGitWorkspaceDiffResult } from "../src/main/domain/workspaceFileTree";

describe("buildGitWorkspaceDiffResult (structured file changes + line counts + patch)", () => {
  it("parses status, numstat additions/deletions, and per-file unified diff hunks", () => {
    const res = buildGitWorkspaceDiffResult({
      statusShortBranch: ["## main...origin/main", " M apps/desktop/src/demo.ts", "?? apps/desktop/src/new.ts"].join("\n"),
      numstatText: ["12\t3\tapps/desktop/src/demo.ts"].join("\n"),
      diffText: [
        "diff --git a/apps/desktop/src/demo.ts b/apps/desktop/src/demo.ts",
        "--- a/apps/desktop/src/demo.ts",
        "+++ b/apps/desktop/src/demo.ts",
        "@@ -1,3 +1,5 @@",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 20;",
        "+const c = 30;",
      ].join("\n"),
    });

    expect(res.ok).toBe(true);
    expect(res.branchLine).toBe("main...origin/main");
    expect(res.files).toHaveLength(2);

    const demo = res.files.find((f) => f.path === "apps/desktop/src/demo.ts");
    expect(demo?.status).toBe("M");
    expect(demo?.additions).toBe(12);
    expect(demo?.deletions).toBe(3);
    expect(demo?.patch).toContain("+const b = 20;");

    const created = res.files.find((f) => f.path === "apps/desktop/src/new.ts");
    expect(created?.status).toBe("??");
  });

  it("merges renames, spaces, and Chinese paths cleanly across status, numstat, and diff (26)", () => {
    const res = buildGitWorkspaceDiffResult({
      statusShortBranch: [
        "## main",
        "R  docs/old name.md -> docs/新方案 2026.md",
        "MM apps/desktop/src/中文模块.ts",
      ].join("\n"),
      numstatText: [
        "5\t2\tdocs/{old name.md => 新方案 2026.md}",
        "3\t1\tapps/desktop/src/中文模块.ts",
      ].join("\n"),
      diffText: [
        "diff --git a/docs/old name.md b/docs/新方案 2026.md",
        "rename from docs/old name.md",
        "rename to docs/新方案 2026.md",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "diff --git a/apps/desktop/src/中文模块.ts b/apps/desktop/src/中文模块.ts",
        "@@ -1 +1 @@",
        "-a",
        "+b",
      ].join("\n"),
    });

    expect(res.files).toHaveLength(2);
    const renamed = res.files.find((f) => f.path === "docs/新方案 2026.md");
    expect(renamed?.status).toBe("R");
    expect(renamed?.additions).toBe(5);
    expect(renamed?.deletions).toBe(2);
    expect(renamed?.patch).toContain("rename to docs/新方案 2026.md");

    const cjk = res.files.find((f) => f.path === "apps/desktop/src/中文模块.ts");
    expect(cjk?.status).toBe("MM");
    expect(cjk?.additions).toBe(3);
    expect(cjk?.deletions).toBe(1);
    expect(cjk?.patch).toContain("+b");
  });
});
