import { useEffect, useState, type ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { SkillDraft } from "@shared/skills";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { toast } from "sonner";
import { useDomainRevision } from "@/lib/useDomainRevision";
import { SkillsTab } from "./skills/SkillsTab";
import { useSkillsManager } from "./skills/useSkillsManager";

interface SkillsSettingsSectionProps {
  /**
   * The packages as the settings page read them: each says which skills are its own, so a row can
   * name the package a skill came with. Until they are read — or when that reading failed — the list
   * is no less correct, only less specific about the package.
   */
  readonly extensions?: readonly ManagedExtensionInfo[];
}

const NO_EXTENSIONS: readonly ManagedExtensionInfo[] = [];

/** Sole skill management surface; other pages link here. */
export function SkillsSettingsSection({ extensions = NO_EXTENSIONS }: SkillsSettingsSectionProps): ReactElement {
  const skillsManager = useSkillsManager();
  const [drafts, setDrafts] = useState<readonly SkillDraft[]>([]);
  const [draftsLoading, setDraftsLoading] = useState(true);

  // Same refresh trigger the memory page uses: something remembered or a package reloaded. Quiet:
  // the page follows a change made elsewhere, so what is on screen stays while it is read again.
  useDomainRevision(["memory", "extensions"], () => skillsManager.refresh(true));

  useEffect(() => {
    void skillsManager.refresh();
    // The manager's functions are stable; the initial read is all this effect owes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadDrafts = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      setDraftsLoading(true);
      setDrafts(await api.memory.listSkillDrafts());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "读取 Skill 草案失败");
    } finally {
      setDraftsLoading(false);
    }
  };

  useEffect(() => {
    void loadDrafts();
  }, []);

  const approveDraft = async (draft: SkillDraft): Promise<void> => {
    if (!window.confirm(`确认将「${draft.name}」写入并启用为 Skill？`)) return;
    const api = getJinnApi();
    if (!api) return;
    try {
      const result = await api.memory.approveSkillDraft(draft.id);
      if (result.reloadError) {
        toast.warning(`Skill 已写入，但扩展重载失败：${result.reloadError}。请稍后重新加载扩展。`);
      } else {
        toast.success(`已启用 Skill：${draft.name}`);
      }
      await Promise.all([loadDrafts(), skillsManager.refresh(true)]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "启用 Skill 草案失败；没有确认写入结果");
    }
  };

  const discardDraft = async (draft: SkillDraft): Promise<void> => {
    if (!window.confirm(`确认丢弃 Skill 草案「${draft.name}」？`)) return;
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.memory.discardSkillDraft(draft.id);
      await loadDrafts();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "丢弃 Skill 草案失败");
    }
  };

  const { skills, loading, error } = skillsManager;
  // A failure is shown for as long as no retry is on its way: the retry shows as reading instead.
  const failed = error !== null && !loading;
  const readingNothingYet = loading && skills.length === 0;

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-2xl border border-border/70 bg-background/60 p-4">
        <h3 className="text-[13px] font-semibold">待确认的 Skill 草案</h3>
        <p className="mt-1 text-[11px] text-muted-foreground">草案不会加载给模型；只有你明确确认后才会写入技能目录并重新加载。</p>
        {draftsLoading ? (
          <p className="py-4 text-xs text-muted-foreground">正在读取草案…</p>
        ) : drafts.length === 0 ? (
          <p className="py-4 text-xs text-muted-foreground">暂无待确认草案。</p>
        ) : (
          <div className="mt-3 space-y-2">
            {drafts.map((draft) => (
              <div key={draft.id} className="rounded-xl bg-surface-recessed/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium">{draft.name}</span>
                  <span className="text-[10px] text-muted-foreground">{new Date(draft.createdAt).toLocaleString()}</span>
                </div>
                <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-[11px] text-muted-foreground">{draft.content}</p>
                {draft.sourceRef && <p className="mt-1 text-[10px] text-muted-foreground">来源：{draft.sourceRef}</p>}
                <div className="mt-2 flex gap-2">
                  <Button size="xs" onClick={() => void approveDraft(draft)}>确认启用</Button>
                  <Button size="xs" variant="ghost" onClick={() => void discardDraft(draft)}>丢弃草案</Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      {failed && (
        <ErrorBanner
          whatHappened={
            skills.length > 0 ? "刚才没能重新读取技能列表，下面显示的是上一次读到的技能。" : "没能读取技能列表。"
          }
          whatToDo="点击「重试」重新读取。"
          whatIsSafe="技能文件都在原位，没有改动。"
          onRetry={() => void skillsManager.refresh()}
        />
      )}
      {readingNothingYet ? (
        <p className="py-3 text-xs text-muted-foreground">正在读取技能列表…</p>
      ) : failed && skills.length === 0 ? null : (
        <SkillsTab
          extensions={extensions}
          skills={skills}
          diagnostics={skillsManager.diagnostics}
          globalSkills={skillsManager.globalSkills}
          globalSkillsBusy={skillsManager.globalSkillsBusy}
          onSkillsChanged={skillsManager.adoptSkills}
          onGlobalSkillsChanged={skillsManager.setGlobalSkillsEnabled}
        />
      )}
    </div>
  );
}
