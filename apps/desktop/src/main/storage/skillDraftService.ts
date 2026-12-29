import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { newId } from "@shared/ids";
import { writeJsonFileSync } from "./atomicJsonStore";
import type { SkillDraft } from "@shared/skills";
import { parseResourceRef } from "@shared/resourceRefs";

function validDraft(value: unknown): value is SkillDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Partial<SkillDraft>;
  return typeof draft.id === "string" && typeof draft.name === "string" && typeof draft.content === "string"
    // Draft ids come from @shared/ids (`skill-draft-<token>`); the hex charset covers legacy ids on disk.
    && /^skill-draft-[0-9a-z-]+$/u.test(draft.id)
    && typeof draft.createdAt === "string" && typeof draft.sourceRef === "string" && Boolean(parseResourceRef(draft.sourceRef));
}

/** File-backed proposals deliberately separate learning from the active Pi skill directory. */
export class SkillDraftService {
  constructor(
    private readonly draftsDir: string,
    private readonly approveSkill: (name: string, content: string) => string,
  ) {}

  list(): readonly SkillDraft[] {
    if (!existsSync(this.draftsDir)) return [];
    return readdirSync(this.draftsDir)
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        try {
          const value: unknown = JSON.parse(readFileSync(join(this.draftsDir, name), "utf8"));
          const expectedId = name.slice(0, -5);
          return validDraft(value) && value.id === expectedId ? [value] : [];
        } catch {
          return [];
        }
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  propose(name: string, content: string, sourceRef: string): SkillDraft {
    const cleanName = name.trim().toLocaleLowerCase();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(cleanName)) throw new Error("Skill 草案名称必须是 kebab-case；未写入。");
    if (!content.trim()) throw new Error("Skill 草案内容不能为空；未写入。");
    const cleanSourceRef = sourceRef.trim();
    if (!parseResourceRef(cleanSourceRef)) throw new Error("Skill 草案必须提供有效的任务、作业或产物引用；未写入。");
    mkdirSync(this.draftsDir, { recursive: true, mode: 0o700 });
    const draft: SkillDraft = {
      id: newId("skill-draft"),
      name: cleanName,
      content,
      sourceRef: cleanSourceRef,
      createdAt: new Date().toISOString(),
    };
    writeJsonFileSync(join(this.draftsDir, `${draft.id}.json`), draft, { mode: 0o600 });
    return draft;
  }

  approve(id: string): { readonly draft: SkillDraft; readonly path: string } {
    const draft = this.list().find((item) => item.id === id);
    if (!draft) throw new Error("未找到这个 Skill 草案；它可能已被处理，请刷新列表。");
    const path = this.approveSkill(draft.name, draft.content);
    rmSync(join(this.draftsDir, `${draft.id}.json`), { force: true });
    return { draft, path };
  }

  discard(id: string): boolean {
    const draft = this.list().find((item) => item.id === id);
    if (!draft) return false;
    rmSync(join(this.draftsDir, `${draft.id}.json`), { force: true });
    return true;
  }
}
