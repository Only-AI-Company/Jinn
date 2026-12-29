import { ArrowRight, ChevronRight, Download, Globe, type LucideIcon, Pencil, Plus, Puzzle, Save } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ManagedExtensionInfo } from "@shared/domain";
import { parseResourceRef, formatResourceRef } from "@shared/resourceRefs";
import type { SkillDiagnosticView } from "@shared/skills";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField, FormRow } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { SearchInput } from "@/components/ui/search-input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAgentName } from "@/lib/useAgentName";
import { useAppStore } from "@/store/useAppStore";
import { SkillDetailView } from "./SkillDetailView";
import {
  SKILL_KIND_BADGES,
  SKILL_SOURCE_FILTERS,
  countSkillRows,
  filterSkillRows,
  listSkillRows,
  resolveSkillFilter,
  type SkillKind,
  type SkillSourceFilter,
} from "./skillSources";
import { DEFAULT_SKILL_TEMPLATE, type GlobalSkillsSetting, type SkillEntry } from "./types";

interface SkillsTabProps {
  readonly skills: readonly SkillEntry[];
  /** Pi loader diagnostics for skills that failed to load and therefore have no row. */
  readonly diagnostics?: readonly SkillDiagnosticView[];
  /**
   * The packages as the settings page read them. Owner identity is already path-bound by the host;
   * the listing only fills in display names and makes「查看所属扩展」reachable.
   */
  readonly extensions?: readonly ManagedExtensionInfo[];
  readonly globalSkills: GlobalSkillsSetting;
  readonly globalSkillsBusy: boolean;
  readonly onSkillsChanged: (next: readonly SkillEntry[]) => void;
  readonly onGlobalSkillsChanged: (enabled: boolean) => Promise<void>;
}

const NO_EXTENSIONS: readonly ManagedExtensionInfo[] = [];

/** One icon per source: the three are told apart at a glance, before a word is read. */
const KIND_ICONS: Readonly<Record<SkillKind, LucideIcon>> = { personal: Pencil, extension: Puzzle, external: Download, global: Globe };

function scrollParentOf(element: HTMLElement | null): HTMLElement | null {
  let cursor = element?.parentElement ?? null;
  while (cursor) {
    const overflow = getComputedStyle(cursor).overflowY;
    if (overflow === "auto" || overflow === "scroll") return cursor;
    cursor = cursor.parentElement;
  }
  return null;
}

interface ListScrollSnapshot {
  readonly element: HTMLElement;
  readonly top: number;
  readonly path: string;
}

/**
 * Skills tab: the skills the boss is offered, each with where it came from, plus create and a
 * full-stage detail view (metadata, complete Markdown/source, resources, editing, deletion).
 * The list state (search, source filter, scroll, focus) stays mounted while the detail is open.
 */
export function SkillsTab({
  skills,
  diagnostics = [],
  extensions = NO_EXTENSIONS,
  globalSkills,
  globalSkillsBusy,
  onSkillsChanged,
  onGlobalSkillsChanged,
}: SkillsTabProps): ReactElement {
  const agentName = useAgentName();
  const focusResource = useAppStore((s) => s.focusResource);
  const resourceFocus = useAppStore((s) => s.resourceFocus);
  const clearResourceFocus = useAppStore((s) => s.clearResourceFocus);
  const skillDetailRequest = useAppStore((s) => s.skillDetailRequest);
  const clearSkillDetailRequest = useAppStore((s) => s.clearSkillDetailRequest);
  const sourcesHeadingId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollSnapshot = useRef<ListScrollSnapshot | null>(null);
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [installingExternal, setInstallingExternal] = useState(false);
  const [externalSource, setExternalSource] = useState("");
  const [installingSkill, setInstallingSkill] = useState(false);
  const [skillName, setSkillName] = useState("");
  const [skillDesc, setSkillDesc] = useState("");
  const [skillBody, setSkillBody] = useState(DEFAULT_SKILL_TEMPLATE);
  const [savingSkill, setSavingSkill] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  // Rollout 07: the settings skills page shares this tab; a local filter keeps reading scalable.
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");

  const rows = useMemo(() => listSkillRows(skills, extensions), [skills, extensions]);
  const counts = countSkillRows(rows);
  const filterInForce = resolveSkillFilter(sourceFilter, counts);
  const visibleRows = filterSkillRows(rows, filterInForce, query);
  const selectedSkill = selectedPath ? skills.find((skill) => skill.path === selectedPath) ?? null : null;
  const listedPaths = useMemo(() => new Set(skills.map((skill) => skill.path)), [skills]);
  const unlistedDiagnostics = useMemo(
    () => diagnostics.filter((diag) => diag.type !== "collision" && (!diag.path || !listedPaths.has(diag.path))),
    [diagnostics, listedPaths],
  );

  const openDetail = useCallback(
    (skillPath: string): void => {
      const container = scrollParentOf(rootRef.current);
      if (container) scrollSnapshot.current = { element: container, top: container.scrollTop, path: skillPath };
      setSelectedPath(skillPath);
      if (container) container.scrollTop = 0;
    },
    [],
  );

  const closeDetail = useCallback((): void => {
    setSelectedPath(null);
  }, []);

  // The list comes back where it was left, and before it is painted. Until 2026-12-19 this ran one
  // frame later: the list showed at the top for a frame and then jumped, and anything that scrolled
  // it inside that frame was pulled back under the pointer.
  useLayoutEffect(() => {
    if (selectedPath !== null) return;
    const snapshot = scrollSnapshot.current;
    if (!snapshot) return;
    scrollSnapshot.current = null;
    snapshot.element.scrollTop = snapshot.top;
    rootRef.current?.querySelector<HTMLElement>(`[data-skill-path="${CSS.escape(snapshot.path)}"]`)?.focus();
  }, [selectedPath]);

  // Exact path from a plugin detail or another page: open that skill even when a same-named one exists.
  useEffect(() => {
    if (!skillDetailRequest) return;
    const exists = skills.some((skill) => skill.path === skillDetailRequest.path);
    clearSkillDetailRequest();
    if (exists) openDetail(skillDetailRequest.path);
  }, [skillDetailRequest, skills, clearSkillDetailRequest, openDetail]);

  // A skill reference resolves by name to the winner; open its detail rather than only highlighting a row.
  useEffect(() => {
    if (!resourceFocus || selectedPath !== null) return;
    const parsed = parseResourceRef(resourceFocus.ref);
    if (parsed?.kind !== "skill") return;
    const found = skills.find((skill) => skill.name === parsed.target);
    if (!found) return;
    openDetail(found.path);
    clearResourceFocus();
  }, [resourceFocus, skills, selectedPath, openDetail, clearResourceFocus]);

  const handleInstallExternalSkill = async (): Promise<void> => {
    const api = getJinnApi();
    const source = externalSource.trim();
    if (!api || !source) return;
    if (typeof api.memory.installExternalSkill !== "function") {
      toast.error("当前运行中的 Jinn Preload 尚未包含外部技能安装接口。请重新构建并完整重启 Jinn 后再试。");
      return;
    }
    setInstallingSkill(true);
    try {
      const result = await api.memory.installExternalSkill(source);
      onSkillsChanged(result.skills);
      setInstallingExternal(false);
      setExternalSource("");
      toast.success(`已安装并加载技能「${result.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。未覆盖现有技能，可以检查地址后重试。` : "安装外部技能失败。现有技能未改动，可以重试。");
    } finally {
      setInstallingSkill(false);
    }
  };

  const handleCreateSkill = async (): Promise<void> => {
    const api = getJinnApi();
    const trimmedName = skillName.trim();
    if (!api || !trimmedName) return;
    setSavingSkill(true);
    try {
      const desc = skillDesc.trim() || `个人技能：${trimmedName}`;
      const body = skillBody.trim();
      const markdown = body.startsWith("---")
        ? body
        : `---\nname: ${JSON.stringify(trimmedName)}\ndescription: ${JSON.stringify(desc)}\n---\n\n${body}\n`;
      const result = await api.memory.saveSkill(trimmedName, markdown);
      onSkillsChanged(result.skills);
      setCreatingSkill(false);
      setSkillName("");
      setSkillDesc("");
      setSkillBody(DEFAULT_SKILL_TEMPLATE);
      if (result.skills.some(skill => skill.path === result.path)) {
        toast.success("已创建并加载技能");
      } else {
        toast.warning("技能已保存，但未出现在可用列表中。请查看加载诊断，原文件已保留。");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建技能失败");
    } finally {
      setSavingSkill(false);
    }
  };

  if (selectedPath !== null) {
    if (!selectedSkill) {
      return (
        <div className="flex flex-col gap-3">
          <Button size="sm" variant="ghost" onClick={closeDetail} className="-ml-2 self-start gap-1 text-xs font-normal">
            返回技能列表
          </Button>
          <p className="rounded-2xl bg-surface-recessed/65 px-4 py-10 text-center text-xs text-muted-foreground">
            这个技能已不在当前列表中（可能已被移动、删除或停用）；返回列表可查看最新状态。
          </p>
        </div>
      );
    }
    return (
      <SkillDetailView
        skill={selectedSkill}
        extensions={extensions}
        onBack={closeDetail}
        onOpenOwner={(id) => {
          closeDetail();
          void focusResource(formatResourceRef({ kind: "extension", target: id }));
        }}
        onSkillsChanged={onSkillsChanged}
      />
    );
  }

  return (
    <div ref={rootRef} className="flex flex-col gap-3">
      <div role="group" aria-label="按来源筛选" className="flex flex-wrap items-center gap-1">
        {SKILL_SOURCE_FILTERS.filter(({ value }) => value !== "global" || counts.global > 0).map(({ value, label }) => {
          const active = filterInForce === value;
          return (
            <Button
              key={value}
              type="button"
              size="xs"
              variant={active ? "secondary" : "ghost"}
              aria-pressed={active}
              aria-label={`${label}（${counts[value]} 个）`}
              onClick={() => setSourceFilter(value)}
            >
              {label}
              <span className="tabular-nums text-muted-foreground">{counts[value]}</span>
            </Button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        <SearchInput
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
          placeholder="搜索技能名称或简介…"
          aria-label="搜索技能"
        />
        <Button size="sm" variant="outline" onClick={() => setInstallingExternal(true)}>
          <Download className="size-3.5" />
          从 GitHub 安装
        </Button>
        <Button size="sm" variant="default" onClick={() => setCreatingSkill(true)}>
          <Plus className="size-3.5" />
          新建技能
        </Button>
      </div>

      <Dialog open={installingExternal} onOpenChange={(open) => { if (!installingSkill) setInstallingExternal(open); }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>从 GitHub 安装技能</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <FormField label="GitHub 仓库或技能目录地址" required>
              <Input
                size="sm"
                value={externalSource}
                onChange={(event) => setExternalSource(event.target.value)}
                placeholder="https://github.com/owner/repo/tree/main/skills/my-skill"
                className="font-mono text-xs"
              />
            </FormField>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              支持仓库根目录自动发现常见 skills/、.agents/skills/ 等目录，也支持用 /tree/分支/路径 地址指定某个技能。技能目录必须包含 SKILL.md，并声明 name 和 description。安装前会校验文件与路径，不会覆盖同名技能。
            </p>
            <p className="text-[11px] leading-relaxed text-warning">
              外部技能包含第三方指令和资源。安装前请确认仓库可信；安装后会从下一次会话起提供给 Agent。
            </p>
          </DialogBody>
          <DialogFooter>
            <Button size="sm" variant="ghost" disabled={installingSkill} onClick={() => setInstallingExternal(false)}>取消</Button>
            <Button size="sm" disabled={installingSkill || !externalSource.trim()} onClick={() => void handleInstallExternalSkill()}>
              <Download className="size-3.5" />
              {installingSkill ? "正在安装…" : "安装并加载"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={creatingSkill} onOpenChange={(open) => setCreatingSkill(open)}>
        <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-2xl">
          <>
            <DialogHeader>
              <DialogTitle className="text-[15px] font-semibold">新建个人技能</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-4">
              <FormRow>
                <FormField label="技能名称（将生成文件夹名）" required>
                  <Input
                    id="skill-name"
                    size="sm"
                    value={skillName}
                    onChange={(e) => setSkillName(e.target.value)}
                    placeholder="例如：weekly-seo-report"
                  />
                </FormField>
                <FormField label="何时触发（简介）">
                  <Input
                    id="skill-desc"
                    size="sm"
                    value={skillDesc}
                    onChange={(e) => setSkillDesc(e.target.value)}
                    placeholder="例如：每周拉取站群流量并输出行动建议"
                  />
                </FormField>
              </FormRow>
              <FormField label="SKILL.md 正文" required>
                <Textarea
                  id="skill-body"
                  rows={10}
                  value={skillBody}
                  onChange={(e) => setSkillBody(e.target.value)}
                  className="font-mono text-xs"
                />
              </FormField>
            </DialogBody>
            <DialogFooter>
              <Button size="sm" variant="ghost" onClick={() => setCreatingSkill(false)}>
                取消
              </Button>
              <Button
                size="sm"
                variant="default"
                disabled={savingSkill || !skillName.trim() || !skillBody.trim()}
                onClick={() => void handleCreateSkill()}
              >
                <Save className="size-3.5" />
                保存并热加载
              </Button>
            </DialogFooter>
          </>
        </DialogContent>
      </Dialog>

      {unlistedDiagnostics.length > 0 && (
        <details className="rounded-2xl bg-surface-recessed/70 px-4 py-3 text-xs">
          <summary className="cursor-pointer select-none">
            <span className="font-medium text-warning">{unlistedDiagnostics.length} 个技能未通过加载检查</span>
            <span className="ml-2 text-muted-foreground">已加载技能仍可正常使用 · 查看详情</span>
          </summary>
          <div className="mt-3 space-y-3 pt-2">
            <p className="text-muted-foreground">以下技能目前不可用。请修正对应文件的名称、简介或格式；原有文件不会因加载失败而丢失。</p>
            {unlistedDiagnostics.map((diagnostic, index) => (
              <div key={`${diagnostic.path ?? "skill"}-${index}`} className="min-w-0 space-y-1 break-words rounded-xl bg-background/85 p-3">
                <div className="font-medium">{diagnostic.path?.split("/").slice(-2, -1)[0] || "技能"}</div>
                <p className="text-muted-foreground">{diagnostic.message === "description is required" ? "缺少技能简介（description）" : diagnostic.message}</p>
                {diagnostic.path && <p className="break-all font-mono text-[11px] text-muted-foreground">{diagnostic.path}</p>}
              </div>
            ))}
          </div>
        </details>
      )}

      {skills.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 px-4 py-10 text-center text-xs text-muted-foreground">
          暂无已加载技能。你可以点击右上角「新建技能」，也可以在 ~/.jinn/skills/ 下给每个技能建一个文件夹、放入 SKILL.md，或让{" "}
          {agentName} 在对话中自动沉淀。
        </p>
      ) : visibleRows.length === 0 ? (
        <p className="rounded-2xl bg-surface-recessed/65 px-4 py-10 text-center text-xs text-muted-foreground">
          {query.trim()
            ? `没有匹配「${query.trim()}」的技能；换个词，或清空搜索看全部。`
            : `没有「${SKILL_SOURCE_FILTERS.find((item) => item.value === filterInForce)?.label}」的技能；点「全部」可以看所有技能。`}
        </p>
      ) : (
        <ul className="flex flex-col gap-1 rounded-2xl bg-surface-recessed/70 p-2">
          {visibleRows.map(({ skill, source }) => {
            const KindIcon = KIND_ICONS[source.kind];
            return (
              <li key={`${skill.source}:${skill.path}`}>
                <Button
                  type="button"
                  variant="ghost"
                  size="row"
                  data-resource-ref={formatResourceRef({ kind: "skill", target: skill.name })}
                  data-skill-path={skill.path}
                  onClick={() => openDetail(skill.path)}
                >
                  {/* Purple marks what the person can change here; the rest is read-only and stays neutral. */}
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-8 shrink-0 items-center justify-center rounded-md",
                      source.kind === "personal" ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground",
                    )}
                  >
                    <KindIcon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="block truncate text-[13px] font-medium text-foreground">{skill.name}</span>
                      {skill.disableModelInvocation && (
                        <span className="shrink-0 text-[10px] text-warning" title="disable-model-invocation：仅手动调用">
                          仅手动
                        </span>
                      )}
                    </span>
                    {/* The description gives way when the row is short; where the skill came from never does. */}
                    <span className="flex min-w-0 items-baseline text-[11px] text-muted-foreground">
                      <span className="min-w-0 truncate" title={skill.description}>
                        {skill.description}
                      </span>
                      <span className="shrink-0">· {source.label}</span>
                    </span>
                    {skill.hides && skill.hides.length > 0 && (
                      <span className="block text-[11px] leading-relaxed text-warning">
                        另有 {skill.hides.length} 个同名技能不会生效（{agentName} 只用这一个）：
                        {skill.hides.map((hidden) => (
                          <span key={hidden} className="block truncate font-mono" title={hidden}>
                            {hidden}
                          </span>
                        ))}
                        把不用的那个改名或删掉即可。
                      </span>
                    )}
                  </span>
                  <Badge variant={source.kind === "personal" ? "accent" : "neutral"}>{SKILL_KIND_BADGES[source.kind]}</Badge>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      <section aria-labelledby={sourcesHeadingId} className="flex flex-col gap-3 border-t border-border pt-4">
        <h3 id={sourcesHeadingId} className="text-[13px] font-semibold">
          技能来源
        </h3>
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          个人技能存放在{" "}
          <code className="rounded bg-surface-recessed px-1 py-0.5 font-mono text-[11px]">~/.jinn/skills/</code>
          ，保存后自动按需热加载；点击任意技能可查看完整正文、资源目录，个人技能可编辑。
        </p>
        {globalSkills.available > 0 && (
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[13px] font-medium">本机其他工具装的技能（{globalSkills.available} 个）</div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                例如 ~/.agents/skills 下给别的编程助手用的。默认不提供给 {agentName}，上面列的才是 {agentName} 能用的；打开后，从你的下一条消息起生效。
              </p>
            </div>
            <Switch
              checked={globalSkills.enabled}
              disabled={globalSkillsBusy}
              aria-label={`把其他工具的技能也提供给 ${agentName}`}
              onCheckedChange={(checked) => void onGlobalSkillsChanged(checked)}
            />
          </div>
        )}
      </section>
    </div>
  );
}
