import { ContextInspector } from "./ContextInspector";
import { ChevronDown, ChevronRight, FileText, Layers, Plug, Puzzle, Sparkles, Wrench } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { ThreadContextSummaryView } from "@shared/contextSummary";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { MemoryEntry } from "@shared/hostBridge";
import { formatResourceRef } from "@shared/resourceRefs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatExtensionDisplayName, formatToolLabel } from "@/lib/labels";
import { useAppStore } from "@/store/useAppStore";

/** Human-readable Chinese labels for known Pi prompt section keys; never shows section body text. */
const SECTION_LABELS: Readonly<Record<string, string>> = {
  preamble: "角色与基础规则",
  method: "工作方法与规则",
  memory: "长期记忆",
  goal: "当前目标",
  project: "项目上下文",
  task: "任务与近期工作",
  browser: "内置浏览器",
  skills: "技能说明",
  tools: "可用工具",
};

function labelForSection(key: string): string {
  return ({ hindsight: "Hindsight 记忆", mcp_servers: "MCP 服务", capabilities: "能力目录", owner_resources: "用户资源", work_quality: "工作质量要求" } as Record<string, string>)[key] ?? SECTION_LABELS[key] ?? key;
}

/** A memory file by what it is on disk: the long-term memory, or another read-in context file. */
function fileLabel(path: string): string {
  if (path.endsWith("MEMORY.md")) return "长期记忆（MEMORY.md）";
  return path;
}

const MEMORY_KIND_LABEL: Readonly<Record<MemoryEntry["kind"], string>> = {
  preference: "偏好",
  rule: "规则",
  fact: "事实",
  workflow: "流程",
  contact: "联系人",
};

/** An entry's type as the person reads it — the one wording, wherever an entry is shown. */
export function memoryKindLabel(kind: MemoryEntry["kind"]): string {
  return MEMORY_KIND_LABEL[kind] ?? kind;
}

/** The line under an entry: where it holds and what kind it is, e.g.「全局 · 规则」. */
export function memoryEntryMeta(entry: Pick<MemoryEntry, "kind" | "scope">): string {
  return `${entry.scope === "global" ? "全局" : entry.scope} · ${memoryKindLabel(entry.kind)}`;
}

/**
 * The packages whose tools this one assembly declared. The install listing says what COULD be
 * there and the outline says what WAS there: a package that is enabled but gave this turn no tool
 * (the terminal, say) is left out, so the group is never the whole install list.
 */
export function extensionsProvidingTools(
  toolNames: readonly string[],
  extensions: readonly ManagedExtensionInfo[],
): readonly ManagedExtensionInfo[] {
  const declared = new Set(toolNames);
  return extensions.filter((extension) => extension.tools.some((tool) => declared.has(tool)));
}

/** Review #6: compaction endings must not blur together. */
function compactionLine(summary: ThreadContextSummaryView): string | null {
  const compaction = summary.compaction;
  if (!compaction) return null;
  if (compaction.outcome === "ok" && !compaction.aborted) return "早期对话已转为摘要。";
  if (compaction.outcome === "aborted") return "上一轮摘要整理被中断；对话仍按原始内容继续。";
  if (compaction.outcome === "failed") return "上次摘要整理没有完成；对话仍按原始内容继续，可再试一次。";
  return "有一轮摘要整理未确认完成；对话按当前内容继续。";
}

const VISIBLE_WITHOUT_EXPAND = 3;

/**
 * Rework round 3 #2: the memory entry list with correct three-state attribution.
 * - `assembledIds !== null`: entries snapshotted at THIS assembly are 「已注入」; the rest are
 *   listed separately as 「生效但未在本轮组装时在场」.
 * - `assembledIds === null` (no outline or no ids): the list is honest — these are the currently
 *   in-force entries, but which ones this round actually assembled is unknown.
 * Collapsed state shows a bounded slice; the toggle text reflects the true hidden count.
 */
function MemoryEntryList({
  entries,
  assembledIds,
  hasMemorySection,
  hasOutline,
  expanded,
  onToggleExpanded,
  onFocusEntry,
}: {
  readonly entries: readonly MemoryEntry[];
  readonly assembledIds: ReadonlySet<string> | null;
  readonly hasMemorySection: boolean;
  readonly hasOutline: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onFocusEntry: (id: string) => void;
}): ReactElement {
  // Conversation-scoped: only entries THIS conversation's last assembly actually carried. The
  // global ledger never leaks into a fresh conversation — nothing assembled, nothing shown.
  const assembled = assembledIds ? entries.filter((entry) => assembledIds.has(entry.id)) : [];
  const visibleAssembled = expanded ? assembled : assembled.slice(0, VISIBLE_WITHOUT_EXPAND);
  const canToggle = assembled.length > VISIBLE_WITHOUT_EXPAND;
  const hiddenCount = assembled.length - VISIBLE_WITHOUT_EXPAND;

  // Two lines, as the design has it: the entry, then where it holds and what kind it is.
  const renderEntry = (entry: MemoryEntry): ReactElement => (
    <li key={entry.id}>
      <button
        type="button"
        title={`${memoryEntryMeta(entry)} · 来源：${entry.reason}`}
        onClick={() => onFocusEntry(entry.id)}
        className="flex w-full cursor-pointer flex-col gap-0.5 rounded px-1.5 py-1 text-left hover:bg-accent/50"
      >
        <span className="flex w-full items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-[12px]">{entry.content}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">›</span>
        </span>
        <span className="truncate text-[11px] text-muted-foreground">{memoryEntryMeta(entry)}</span>
      </button>
    </li>
  );

  return (
    <>
      <ul className="flex flex-col gap-1">
        {visibleAssembled.map((entry) => renderEntry(entry))}
      </ul>
      {canToggle && (
        <button
          type="button"
          onClick={onToggleExpanded}
          className="self-start cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
        >
          {expanded ? "收起" : `展开其余 ${hiddenCount} 条`}
        </button>
      )}
    </>
  );
}

interface SessionContextSectionsProps {
  readonly summary: ThreadContextSummaryView | null;
  readonly summaryUnavailable: boolean;
  /** The entries currently in force (review #3): named, typed, and linked to their sources. */
  readonly memoryEntries: readonly MemoryEntry[];
  readonly memoryAvailable: boolean;
  readonly onRetryMemory: () => void;
  /** What is installed; only the packages whose tools this assembly declared get a group. */
  readonly extensions: readonly ManagedExtensionInfo[];
}

/**
 * Rollout 05b/05c + rework: read-only current-context sections inside SessionDetailPanel — the
 * prompt structure (names only), the memory entries in force (named and linked to their sources),
 * the files read into the assembly, the candidate skills, the tools declared, and the packages
 * that provided those tools. Never shows raw prompt text, secrets, or historical snapshots;
 * degrades per-section when data is absent.
 */
export function SessionContextSections({
  summary,
  summaryUnavailable,
  memoryEntries,
  memoryAvailable,
  onRetryMemory,
  extensions,
}: SessionContextSectionsProps): ReactElement {
  const focusResource = useAppStore((s) => s.focusResource);
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [skillsExpanded, setSkillsExpanded] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [memoryExpanded, setMemoryExpanded] = useState(false);

  const outline = summary?.outline ?? null;
  const hasMemorySection = outline ? outline.sectionNames.includes("memory") : false;
  const files = outline?.contextFiles ?? [];
  const skills = outline?.skills ?? [];
  const tools = outline?.toolNames ?? [];
  // Rework #2: only entries snapshotted at THIS assembly may carry 「已纳入本轮」 — never entries
  // other conversations added afterwards. Without ids the panel says so instead of guessing.
  const assembledIds = outline?.memoryEntryIds ? new Set(outline.memoryEntryIds) : null;
  const providedExtensions = outline ? extensionsProvidingTools(outline.toolNames, extensions) : [];

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border px-3 py-2.5">
      {/* 1. Context structure & compaction */}
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[12px] font-medium">
            <Layers className="size-3.5 text-muted-foreground" aria-hidden />
            上下文与资源
          </span>

        </div>

        {summaryUnavailable ? (
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>暂时读不到当前上下文构成；不影响继续对话。</span>
            <Button type="button" size="xs" variant="ghost" onClick={onRetryMemory}>
              重试
            </Button>
          </div>
        ) : (
          <>
            <ContextInspector request={summary?.request} sections={outline?.sectionNames.map((name) => ({ name: labelForSection(name), chars: outline.sectionSizes?.find((item) => item.name === name)?.chars }))} />
            {(() => {
              const line = summary ? compactionLine(summary) : null;
              return line ? <p className="text-[11px] text-muted-foreground">{line}</p> : null;
            })()}

          </>
        )}
      </section>

      {/* 2. Memory: only what THIS conversation's assembly actually carried. Empty = nothing rendered. */}
      {memoryAvailable && outline !== null && hasMemorySection && (
      <section className="flex flex-col gap-1.5 border-t border-border pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[12px] font-medium">
            <Sparkles className="size-3.5 text-muted-foreground" aria-hidden />
            长期记忆
          </span>
          <Button type="button" size="xs" variant="link" onClick={() => useAppStore.getState().setPage("memory")}>
            全部记忆
          </Button>
        </div>
        {!memoryAvailable ? (
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>暂时读不到记忆条目；对话与输入不受影响。</span>
            <Button type="button" size="xs" variant="ghost" onClick={onRetryMemory}>
              重试
            </Button>
          </div>
        ) : (
          <MemoryEntryList
            entries={memoryEntries}
            assembledIds={assembledIds}
            hasMemorySection={hasMemorySection}
            hasOutline={outline !== null}
            expanded={memoryExpanded}
            onToggleExpanded={() => setMemoryExpanded((v) => !v)}
            onFocusEntry={(id) => void focusResource(formatResourceRef({ kind: "memory", target: id }))}
          />
        )}
        {outline && files.length > 0 && (
          <>
            <p className="mt-1 text-[11px] text-muted-foreground">本轮读入的文件：</p>
            <ul className="flex flex-col gap-1">
              {(filesExpanded ? files : files.slice(0, 3)).map((file) => (
                <li key={file.path}>
                  <button
                    type="button"
                    onClick={() => void focusResource(formatResourceRef({ kind: "file", target: file.path }))}
                    className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 text-left text-[12px] hover:bg-accent/50"
                  >
                    <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate">{fileLabel(file.path)}</span>
                    <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{file.chars.toLocaleString()} 字</span>
                  </button>
                </li>
              ))}
            </ul>
            {files.length > 3 && (
              <button
                type="button"
                onClick={() => setFilesExpanded((v) => !v)}
                className="self-start cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
              >
                {filesExpanded ? "收起文件" : `展开其余 ${files.length - 3} 个`}
              </button>
            )}
          </>
        )}
      </section>
      )}

      {/* 3. Skills the assembly offered as candidates (review #3): Pi may still drop some, so the
          section says 候选 rather than claiming what the model finally saw. */}
      {outline && skills.length > 0 && (
        <section className="flex flex-col gap-1.5 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[12px] font-medium">
              <Plug className="size-3.5 text-muted-foreground" aria-hidden />
              候选技能（{skills.length}）
            </span>
            <span className="flex items-center gap-2">
              {skills.length > 3 && (
                <button
                  type="button"
                  onClick={() => setSkillsExpanded((v) => !v)}
                  className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {skillsExpanded ? "收起" : "展开全部"}
                </button>
              )}
              <Button
                type="button"
                size="xs"
                variant="link"
                aria-label="管理技能"
                onClick={() => useAppStore.getState().openSettingsTab("skills")}
              >
                管理
              </Button>
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(skillsExpanded ? skills : skills.slice(0, 3)).map((skill) => (
              <button
                key={skill.name}
                type="button"
                title={skill.description}
                onClick={() => void focusResource(formatResourceRef({ kind: "skill", target: skill.name }))}
                className="cursor-pointer rounded-md border border-border px-2 py-0.5 text-[11px] hover:border-primary/40 hover:bg-accent/50"
              >
                {skill.name}
              </button>
            ))}
          </div>
          <p className="text-[10px] leading-relaxed text-muted-foreground"></p>
        </section>
      )}

      {/* 3b. The packages that provided this assembly's tools: named, each a way to its own card. */}
      {outline && providedExtensions.length > 0 && (
        <section className="flex flex-col gap-1.5 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[12px] font-medium">
              <Puzzle className="size-3.5 text-muted-foreground" aria-hidden />
              扩展（{providedExtensions.length}）
            </span>
            <Button
              type="button"
              size="xs"
              variant="link"
              aria-label="管理扩展"
              onClick={() => useAppStore.getState().openSettingsTab("plugins")}
            >
              管理
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {providedExtensions.map((extension) => {
              const displayName = formatExtensionDisplayName(extension);
              const active = extension.status === "ready" && extension.enabled;
              return (
                <button
                  key={extension.id}
                  type="button"
                  data-resource-ref={formatResourceRef({ kind: "extension", target: extension.id })}
                  title={extension.description || displayName}
                  onClick={() => void focusResource(formatResourceRef({ kind: "extension", target: extension.id }))}
                  className={
                    active
                      ? "max-w-full cursor-pointer truncate rounded-md border border-primary/25 bg-primary/8 px-2 py-0.5 text-[11px] font-medium text-foreground hover:border-primary/45 hover:bg-primary/14"
                      : "max-w-full cursor-pointer truncate rounded-md border border-border px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/40 hover:bg-accent/50"
                  }
                >
                  {displayName}
                </button>
              );
            })}
          </div>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            
          </p>
        </section>
      )}

      {/* 4. Tools declared in this assembly */}
      {outline && tools.length > 0 && (
        <section className="flex flex-col gap-1.5 border-t border-border pt-3">
          <button
            type="button"
            onClick={() => setToolsExpanded((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 text-[12px] font-medium"
          >
            <span className="flex items-center gap-1.5">
              <Wrench className="size-3.5 text-muted-foreground" aria-hidden />
              组装工具（{tools.length}）
            </span>
            {toolsExpanded ? <ChevronDown className="size-3 text-muted-foreground" /> : <ChevronRight className="size-3 text-muted-foreground" />}
          </button>
          {toolsExpanded && (
            <div className="flex flex-wrap gap-1">
              {tools.map((name) => (
                <Badge key={name} variant="neutral">
                  {formatToolLabel(name)}
                </Badge>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
