import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { packageSourceId } from "../src/main/pi/extensionSources";
import { discoverSkillDirectory, parseGitHubSkillSource } from "../src/main/pi/externalSkillInstaller";

describe("Pi package source identity", () => {
  it("preserves git: shorthand as a remote source instead of resolving it as a local path", () => {
    expect(packageSourceId("git:github.com/DietrichGebert/ponytail")).toBe("git:github.com/DietrichGebert/ponytail");
  });

  it("preserves HTTPS and SSH remote package sources", () => {
    expect(packageSourceId("https://github.com/user/repo.git")).toBe("https://github.com/user/repo.git");
    expect(packageSourceId("git@github.com:user/repo.git")).toBe("git@github.com:user/repo.git");
  });
});

describe("GitHub Skill source", () => {
  it("discovers the repository-named skill inside a conventional skills directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "jinn-skill-discovery-"));
    try {
      const skillDir = join(root, "skills", "ponytail");
      const mirrorDir = join(root, ".openclaw", "skills", "ponytail");
      await mkdir(skillDir, { recursive: true });
      await mkdir(mirrorDir, { recursive: true });
      await writeFile(join(skillDir, "SKILL.md"), "---\nname: ponytail\ndescription: Canonical skill\n---\n\nBody\n");
      await writeFile(join(mirrorDir, "SKILL.md"), "---\nname: ponytail\ndescription: Mirrored skill\n---\n\nBody\n");
      await expect(discoverSkillDirectory(root, "ponytail")).resolves.toBe(skillDir);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });


  it("accepts a repository root", () => {
    expect(parseGitHubSkillSource("https://github.com/DietrichGebert/ponytail")).toMatchObject({
      cloneUrl: "https://github.com/DietrichGebert/ponytail.git",
      source: "https://github.com/DietrichGebert/ponytail",
    });
  });

  it("extracts branch and subdirectory from a GitHub tree URL", () => {
    expect(parseGitHubSkillSource("https://github.com/DietrichGebert/ponytail/tree/main/skills/ponytail")).toMatchObject({
      ref: "main",
      subpath: "skills/ponytail",
    });
  });

  it("rejects non-GitHub hosts and malformed path traversal", () => {
    expect(() => parseGitHubSkillSource("https://evil.example/user/repo")).toThrow();
    expect(() => parseGitHubSkillSource("https://github.com/user/repo/tree/main/../secret")).toThrow();
  });
});
