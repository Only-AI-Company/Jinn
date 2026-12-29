import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillDraftService } from "../src/main/storage/skillDraftService";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("SkillDraftService", () => {
  it("keeps a proposal out of the active skill store until explicit approval", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-skill-drafts-"));
    dirs.push(dir);
    const approve = vi.fn(() => "/skills/research/SKILL.md");
    const service = new SkillDraftService(dir, approve);

    const draft = service.propose("research-follow-up", "# Follow up\n\nCheck the source.", "task:task-1");
    expect(service.list()).toEqual([draft]);
    expect(approve).not.toHaveBeenCalled();

    expect(service.approve(draft.id)).toEqual({ draft, path: "/skills/research/SKILL.md" });
    expect(approve).toHaveBeenCalledWith("research-follow-up", "# Follow up\n\nCheck the source.");
    expect(service.list()).toEqual([]);
  });

  it("rejects invalid or empty proposals and can discard a pending one", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-skill-drafts-"));
    dirs.push(dir);
    const service = new SkillDraftService(dir, () => "/unused");
    expect(() => service.propose("not valid", "content", "task:task-1")).toThrow();
    expect(() => service.propose("valid-name", "  ", "task:task-1")).toThrow();
    expect(() => service.propose("valid-name", "method", "not-a-reference")).toThrow();
    const draft = service.propose("valid-name", "method", "task:task-2");
    expect(service.discard(draft.id)).toBe(true);
    expect(service.discard(draft.id)).toBe(false);
    expect(service.list()).toEqual([]);
  });

  it("ignores malformed draft identities instead of using them as file paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "jinn-skill-drafts-"));
    dirs.push(dir);
    writeFileSync(join(dir, "untrusted.json"), JSON.stringify({
      id: "../../outside",
      name: "valid-name",
      content: "method",
      createdAt: new Date().toISOString(),
    }));
    const service = new SkillDraftService(dir, () => "/unused");
    expect(service.list()).toEqual([]);
    expect(service.discard("../../outside")).toBe(false);
  });
});
