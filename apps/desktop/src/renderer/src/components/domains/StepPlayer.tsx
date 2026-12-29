import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleOff,
  CirclePause,
  CircleSlash,
  Folder,
  Layers,
  Loader2,
  Paperclip,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { toast } from "sonner";
import { alwaysAskRuleMatches, alwaysAskRuleText, BROWSER_MCP_PREFIX, needsBrowserIntent, type BrowserStepFacts } from "@shared/hostBridge";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { formatToolLabel } from "@/lib/labels";
import { cn } from "@/lib/cn";
import { stepLabel, stepOutcome, type StepOutcome } from "@/components/domains/stepLabels";
import {
  compactTargetText,
  findCommonPathPrefix,
  formatStepDisplayName,
  groupStepsForDisplay,
  hasMergeableGroups,
  parseStepArgs,
  parseStepOutput,
  stripPathPrefix,
  type IndexedStep,
} from "@/components/domains/stepPresentation";
import type { TimelineToolStep } from "@/store/chatSlice";
import { useBrowserAlwaysAskStore } from "@/store/browserAlwaysAskStore";

export interface StepPlayerProps {
  readonly steps: readonly TimelineToolStep[];
  /** True while the owning assistant turn is still running (prevents false green checkmark between tool calls). */
  readonly turnStreaming?: boolean;
}

function summarizeStepLabels(steps: readonly TimelineToolStep[]): string {
  const counts = new Map<string, number>();
  for (const step of steps) {
    const label = formatToolLabel(step.toolName);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const entries = Array.from(counts.entries());
  const top = entries
    .slice(0, 3)
    .map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
  if (entries.length > 3) {
    top.push("等");
  }
  return top.join(" · ");
}

/** A step that did not come back as hoped arrives as `"<raw tool name> 失败：<reason>"` (or 未执行 / 等你决定); show it with the same display label as the row. */
function outcomeText(step: TimelineToolStep): string {
  const rest = step.summary.startsWith(step.toolName) ? step.summary.slice(step.toolName.length) : step.summary;
  return `${formatToolLabel(step.toolName)}${rest}`;
}

function rowDisplayName(step: TimelineToolStep): string {
  if (step.browserStep?.what) return stepLabel(step);
  return formatStepDisplayName(step.toolName);
}

function stepTargetPreview(step: TimelineToolStep, activePrefix: string | null): string | null {
  const parsed = parseStepArgs(step.argsPreview);
  if (!parsed.primaryValue) return null;
  const displayValue = parsed.primaryIsPath
    ? stripPathPrefix(parsed.primaryValue, activePrefix)
    : parsed.primaryValue;
  return compactTargetText(displayValue, 52);
}

/**
 * On a browser step that saved a file: open it, or show it in the Finder. The file was saved under the
 * artifacts directory this run writes to; the host refuses anything outside it, so the row only has to
 * offer what the result named.
 */
function SavedFileStep({ facts }: { readonly facts: BrowserStepFacts }): ReactElement | null {
  const [busy, setBusy] = useState(false);
  const path = facts.savedFile;
  if (!path) return null;
  const name = path.split("/").pop() || path;
  const open = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || busy) return;
    setBusy(true);
    try {
      await api.browser.openArtifact(path);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `没有打开「${name}」。文件未受影响；可以在 Finder 里找它，或换一个默认应用。`);
    } finally {
      setBusy(false);
    }
  };
  const reveal = (): void => {
    void getJinnApi()?.browser.revealArtifact(path).catch(() => undefined);
  };
  return (
    <span className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        onClick={() => void open()}
        disabled={busy}
        title={`打开 ${path}`}
        className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-primary hover:bg-primary/10 disabled:opacity-60"
      >
        <Paperclip className="size-3" />
        {name}
      </button>
      <button
        type="button"
        onClick={reveal}
        title="在 Finder 中显示"
        className="rounded px-1 py-0.5 text-[10.5px] text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        在 Finder
      </button>
    </span>
  );
}

/**
 * On a browser step that has finished: "always ask me about this", and taking that back. A step the
 * person listed is asked about from then on whatever the boss calls it, so the way back stays in view.
 */
function AlwaysAskStep({ facts }: { readonly facts: BrowserStepFacts }): ReactElement | null {
  // A read-only step (a screenshot, a found link) is never asked about, so there is nothing to list.
  const askable = facts.tool === "browser_navigate" || needsBrowserIntent(`${BROWSER_MCP_PREFIX}${facts.tool}`);
  const rules = useBrowserAlwaysAskStore((s) => s.rules);
  const add = useBrowserAlwaysAskStore((s) => s.add);
  const remove = useBrowserAlwaysAskStore((s) => s.remove);
  const [busy, setBusy] = useState(false);
  if (!askable) return null;
  const covering = rules.find((rule) => alwaysAskRuleMatches(rule, facts)) ?? null;

  const toggle = async (): Promise<void> => {
    setBusy(true);
    try {
      if (covering) {
        await remove(covering);
        toast.success(`已取消：${alwaysAskRuleText(covering)}不再先问你`);
        return;
      }
      const kept = await add({ site: facts.site, tool: facts.tool, ...(facts.subject ? { subject: facts.subject } : {}) });
      toast.success(`已记下：以后${alwaysAskRuleText(kept)}之前都会先问你`, {
        action: {
          label: "撤销",
          onClick: () => {
            void remove(kept).catch(() => toast.error("没有撤销成功。可以在「设置 › 浏览器」的「总是先问我的操作」里取消。"));
          },
        },
      });
    } catch (err) {
      toast.error(err instanceof Error ? `${err.message}。没有记下，这一步不受影响。` : "没有记下，可以再点一次。");
    } finally {
      setBusy(false);
    }
  };

  // A step on no site in particular (an empty page) is not something a rule can name.
  if (!facts.site) return null;
  return (
    <Button
      size="xs"
      variant="ghost"
      aria-pressed={covering !== null}
      disabled={busy}
      onClick={() => void toggle()}
      // Shown when the row is pointed at, and always once it says the step is one the person listed.
      className={cn(
        "ml-auto shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
        covering !== null && "opacity-100",
      )}
    >
      {covering ? "已设为先问 · 取消" : "以后这类都问我"}
    </Button>
  );
}

function StepDetailPanel({
  step,
  activePrefix,
}: {
  readonly step: TimelineToolStep;
  readonly activePrefix: string | null;
}): ReactElement {
  const [viewMode, setViewMode] = useState<"summary" | "raw">("summary");
  const parsedArgs = useMemo(() => parseStepArgs(step.argsPreview), [step.argsPreview]);
  const parsedOutput = useMemo(
    () => parseStepOutput(step.outputPreview, step.toolName),
    [step.outputPreview, step.toolName],
  );

  return (
    <div className="ml-5 mt-1 space-y-1.5 rounded-lg border border-border/50 bg-background/70 p-2 text-[10.5px]">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-[10px] text-muted-foreground">{step.toolName}</span>
        <div className="inline-flex shrink-0 items-center rounded-md border border-border/60 bg-surface-recessed/70 p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => setViewMode("summary")}
            className={cn(
              "rounded px-1.5 py-0.5 transition-colors",
              viewMode === "summary"
                ? "bg-background font-medium text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            摘要
          </button>
          <button
            type="button"
            onClick={() => setViewMode("raw")}
            className={cn(
              "rounded px-1.5 py-0.5 transition-colors",
              viewMode === "raw"
                ? "bg-background font-medium text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Raw
          </button>
        </div>
      </div>

      {viewMode === "summary" ? (
        <div className="space-y-1.5">
          {parsedArgs.entries.length > 0 && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 rounded bg-surface-recessed/60 px-2 py-1 text-[10.5px]">
              {parsedArgs.entries.map((entry) => {
                const value = entry.isPath ? stripPathPrefix(entry.value, activePrefix) : entry.value;
                return (
                  <span key={entry.key} className="inline-flex min-w-0 max-w-full items-baseline gap-1">
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{entry.key}:</span>
                    <span className="truncate font-mono text-foreground/90" title={entry.value}>
                      {value}
                    </span>
                  </span>
                );
              })}
            </div>
          )}

          {parsedOutput.untrustedSource && (
            <div
              className="flex items-center gap-1.5 rounded bg-warning/10 px-2 py-1 text-[10px] text-warning"
              title="外部检索或第三方来源数据仅作参考，系统已将其与可执行指令隔离"
            >
              <ShieldAlert className="size-3 shrink-0" />
              <span>已隔离外部数据（来源：{parsedOutput.untrustedSource}），仅作参考</span>
            </div>
          )}

          {parsedOutput.cleanedText && (
            <pre className="max-h-40 overflow-y-auto rounded bg-card/90 px-2 py-1.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap break-words text-foreground/90">
              {parsedOutput.cleanedText}
            </pre>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          {step.argsPreview && (
            <pre className="max-h-28 overflow-auto rounded bg-surface-recessed/60 px-2 py-1 font-mono text-[10.5px] whitespace-pre-wrap break-words text-muted-foreground">
              {step.argsPreview}
            </pre>
          )}
          {step.outputPreview && (
            <pre className="max-h-40 overflow-auto rounded border border-border/50 bg-card px-2 py-1 font-mono text-[10.5px] whitespace-pre-wrap break-words text-foreground/90">
              {step.outputPreview}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function StepRow({
  step,
  index,
  allowDetailToggle,
  activePrefix,
  showRawName,
}: {
  readonly step: TimelineToolStep;
  readonly index: number;
  readonly allowDetailToggle: boolean;
  readonly activePrefix: string | null;
  readonly showRawName: boolean;
}): ReactElement {
  const [detailOpen, setDetailOpen] = useState(false);
  const failed = step.status === "error";
  // Interrupted: it never returned, and whatever it started may still have taken effect — a warning, not a neutral row.
  const interrupted = step.status === "interrupted";
  // Held: the host stopped it before it ran, so nothing happened. It is not a breakdown; one that
  // is parked waits for the person, and is marked so that they know it is theirs to decide.
  const held = step.status === "held";
  const needsLook = failed || interrupted || held;
  const hasPayload = Boolean(step.argsPreview || step.outputPreview);
  const canToggle = allowDetailToggle && hasPayload;

  const target = useMemo(() => stepTargetPreview(step, activePrefix), [step, activePrefix]);
  const parsedOutput = useMemo(
    () => parseStepOutput(step.outputPreview, step.toolName),
    [step.outputPreview, step.toolName],
  );

  return (
    <li className="group text-[11px]">
      <div className="flex items-start gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-background/60">
        <span className="mt-0.5 flex shrink-0 items-center">
          {step.status === "running" && <Loader2 className="size-3 animate-spin text-primary" />}
          {step.status === "done" && <CheckCircle2 className="size-3 text-success" />}
          {failed && <XCircle className="size-3 text-destructive" />}
          {interrupted && <CircleSlash className="size-3 text-warning" />}
          {held && step.held === "parked" && <CirclePause className="size-3 text-warning" />}
          {held && step.held !== "parked" && <CircleOff className="size-3 text-warning" />}
        </span>

        <span className="mt-0.5 shrink-0 font-mono text-[10px] text-muted-foreground">#{index + 1}</span>

        <button
          type="button"
          disabled={!canToggle}
          onClick={() => canToggle && setDetailOpen((open) => !open)}
          aria-expanded={canToggle ? detailOpen : undefined}
          className={cn(
            "flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-left",
            canToggle ? "cursor-pointer" : "cursor-default",
            failed && "text-destructive",
            (interrupted || held) && "text-warning",
          )}
        >
          {needsLook ? (
            <span className="min-w-0 break-words">{outcomeText(step)}</span>
          ) : (
            <>
              <span className="shrink-0 font-medium text-foreground" title={step.toolName}>
                {rowDisplayName(step)}
              </span>
              {showRawName && (
                <span className="shrink-0 rounded bg-background/80 px-1 py-px font-mono text-[9.5px] text-muted-foreground">
                  {step.toolName}
                </span>
              )}
              {target && (
                <span className="min-w-0 truncate font-mono text-[10.5px] text-muted-foreground" title={target}>
                  {target}
                </span>
              )}
            </>
          )}

          {!needsLook && (parsedOutput.meta || parsedOutput.untrustedSource) && (
            <span className="ml-auto flex shrink-0 items-center gap-1">
              {parsedOutput.untrustedSource && (
                <span
                  className="inline-flex items-center gap-0.5 rounded bg-warning/10 px-1 py-px text-[9.5px] text-warning"
                  title={`已隔离外部数据（${parsedOutput.untrustedSource}）`}
                >
                  <ShieldAlert className="size-2.5" />
                  外部数据
                </span>
              )}
              {parsedOutput.meta && (
                <span className="rounded bg-background/80 px-1.5 py-px text-[10px] text-muted-foreground">
                  {parsedOutput.meta}
                </span>
              )}
            </span>
          )}

          {canToggle && (
            <span className={cn("shrink-0 text-muted-foreground", !parsedOutput.meta && !parsedOutput.untrustedSource && "ml-auto")}>
              {detailOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            </span>
          )}
        </button>

        {step.browserStep && step.status !== "running" && <SavedFileStep facts={step.browserStep} />}
        {step.browserStep && step.status !== "running" && <AlwaysAskStep facts={step.browserStep} />}
      </div>

      {canToggle && detailOpen && <StepDetailPanel step={step} activePrefix={activePrefix} />}
    </li>
  );
}

function StepGroupRow({
  toolName,
  items,
  activePrefix,
  showRawName,
}: {
  readonly toolName: string;
  readonly items: readonly IndexedStep[];
  readonly activePrefix: string | null;
  readonly showRawName: boolean;
}): ReactElement {
  const [groupOpen, setGroupOpen] = useState(false);
  const firstIndex = items[0]?.index ?? 0;
  const lastIndex = items[items.length - 1]?.index ?? firstIndex;
  const targetsPreview = useMemo(() => {
    const names = items
      .map(({ step }) => stepTargetPreview(step, activePrefix))
      .filter((value): value is string => Boolean(value));
    if (names.length === 0) return null;
    const head = names.slice(0, 2).join("、");
    return names.length > 2 ? `${head} 等` : head;
  }, [items, activePrefix]);

  return (
    <li className="text-[11px]">
      <button
        type="button"
        onClick={() => setGroupOpen((open) => !open)}
        aria-expanded={groupOpen}
        className="flex w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-background/60"
      >
        <CheckCircle2 className="size-3 shrink-0 text-success" />
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          #{firstIndex + 1}–{lastIndex + 1}
        </span>
        <span className="shrink-0 font-medium text-foreground" title={toolName}>
          {formatStepDisplayName(toolName)}
        </span>
        <span className="shrink-0 rounded-full bg-primary/10 px-1.5 py-px font-mono text-[10px] font-medium text-primary">
          ×{items.length}
        </span>
        {showRawName && (
          <span className="shrink-0 rounded bg-background/80 px-1 py-px font-mono text-[9.5px] text-muted-foreground">
            {toolName}
          </span>
        )}
        {targetsPreview && (
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted-foreground" title={targetsPreview}>
            {targetsPreview}
          </span>
        )}
        <span className="ml-auto shrink-0 text-muted-foreground">
          {groupOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </span>
      </button>

      {groupOpen && (
        <ul className="mt-1 ml-3.5 space-y-1 border-l border-border/60 pl-2">
          {items.map(({ step, index }) => (
            <StepRow
              key={`${step.id}-${index}`}
              step={step}
              index={index}
              allowDetailToggle
              activePrefix={activePrefix}
              showRawName={showRawName}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * The shape of a run, not one flag for all of it: a green ring means every step came back, and any
 * failure, unanswered or held-back step takes its share of the ring in red or amber. A ring says
 * "how much of the run came back" without reading as execution progress, so no number is shown.
 */
function StepOutcomeBadge({ outcome }: { readonly outcome: StepOutcome }): ReactElement {
  const doneEnd = outcome.total > 0 ? (outcome.done / outcome.total) * 100 : 0;
  const needsLook = outcome.interrupted + outcome.held;
  const needsLookEnd = outcome.total > 0 ? doneEnd + (needsLook / outcome.total) * 100 : 0;
  const ring = `conic-gradient(var(--success) 0 ${doneEnd}%, var(--warning) ${doneEnd}% ${needsLookEnd}%, var(--destructive) ${needsLookEnd}% 100%)`;
  const parts = [`${outcome.done} 步成功`];
  if (outcome.failed > 0) parts.push(`${outcome.failed} 步失败`);
  if (outcome.interrupted > 0) parts.push(`${outcome.interrupted} 步中断`);
  if (outcome.parked > 0) parts.push(`${outcome.parked} 步等你决定`);
  if (outcome.held - outcome.parked > 0) parts.push(`${outcome.held - outcome.parked} 步未执行`);
  return (
    <span className="inline-flex shrink-0 items-center" title={parts.join(" · ")}>
      <span
        aria-hidden="true"
        className="relative inline-flex size-4 items-center justify-center rounded-full"
        style={{ background: ring }}
      >
        <span className="absolute inset-[3.5px] rounded-full bg-surface-recessed" />
      </span>
    </span>
  );
}

/**
 * Tool steps of one assistant message, folded to one line. A step that failed, never came back or
 * was held back before it ran is never folded away: its reason stays on screen, so it is not
 * something to go hunting for in a log. Expanding the card reveals a scannable timeline with
 * optional adjacent-step merging, common-prefix stripping, and per-step Summary/Raw disclosure.
 */
export function StepPlayer({ steps, turnStreaming = false }: StepPlayerProps): ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const [mergeAdjacent, setMergeAdjacent] = useState(true);
  const [hideCommonPrefix, setHideCommonPrefix] = useState(true);
  const [showRawName, setShowRawName] = useState(false);

  // Whether a browser step is one the person listed is known only once the list has been read.
  useEffect(() => {
    void useBrowserAlwaysAskStore.getState().load().catch(() => undefined);
  }, []);

  const commonPrefix = useMemo(() => findCommonPathPrefix(steps), [steps]);
  const indexed = useMemo<readonly IndexedStep[]>(
    () => steps.map((step, index) => ({ step, index })),
    [steps],
  );
  const mergeAvailable = useMemo(() => hasMergeableGroups(indexed), [indexed]);
  const displayItems = useMemo(
    () => groupStepsForDisplay(indexed, mergeAdjacent),
    [indexed, mergeAdjacent],
  );

  if (steps.length === 0) return null;

  const runningSteps = steps.filter((step) => step.status === "running");
  const activeStep = runningSteps[runningSteps.length - 1];
  const digest = summarizeStepLabels(steps);
  const outcome = stepOutcome(steps);
  // A held-back step stays on screen like a failure does: what did not happen, and why, is not to be hunted for.
  const attentionRows = indexed.filter(
    ({ step }) => step.status === "error" || step.status === "interrupted" || step.status === "held",
  );
  const outcomeParts = [
    outcome.failed > 0 ? `${outcome.failed} 项失败` : "",
    // Interrupted covers a step the stop cut and one the end of a turn left without a result.
    outcome.interrupted > 0 ? `${outcome.interrupted} 项中断` : "",
    outcome.parked > 0 ? `${outcome.parked} 项等你决定` : "",
    outcome.held - outcome.parked > 0 ? `${outcome.held - outcome.parked} 项未执行` : "",
  ].filter(Boolean);
  const outcomeNote = outcomeParts.length > 0 ? `（${outcomeParts.join("，")}）` : "";
  // A run that did not come back whole does not get the plain green mark: something in it is to be looked at.
  const needsLook = outcome.failed > 0 || outcome.interrupted > 0 || outcome.held > 0;
  const activePrefix = hideCommonPrefix ? commonPrefix : null;
  const prefixLabel = commonPrefix ? commonPrefix.split("/").filter(Boolean).pop() ?? commonPrefix : null;

  return (
    <div className="my-1 ml-9 rounded-xl bg-surface-recessed/85 px-3 py-2 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        {expanded ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
        {runningSteps.length > 0 || turnStreaming ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
        ) : needsLook ? (
          <StepOutcomeBadge outcome={outcome} />
        ) : (
          <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        )}
        <span className="min-w-0 flex-1 truncate">
          {runningSteps.length > 0
            ? `正在${activeStep ? formatToolLabel(activeStep.toolName) : "执行工具"}（第 ${steps.length} 步）`
            : turnStreaming
              ? `已执行 ${steps.length} 个步骤，正在继续处理…${outcomeNote}`
              : `已执行 ${steps.length} 个步骤${digest ? ` · ${digest}` : ""}${outcomeNote}`}
        </span>
      </button>

      {expanded && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-1.5 pb-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {commonPrefix && prefixLabel && (
              <span
                title={commonPrefix}
                className={cn(
                  "inline-flex max-w-[240px] items-center gap-1 truncate rounded-md bg-background/80 px-1.5 py-0.5 font-mono text-[10px]",
                  hideCommonPrefix ? "text-foreground/85" : "text-muted-foreground line-through",
                )}
              >
                <Folder className="size-2.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{prefixLabel}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1 text-[10px]">
            <button
              type="button"
              aria-pressed={mergeAdjacent}
              onClick={() => setMergeAdjacent((value) => !value)}
              title={mergeAvailable ? "合并或展开相邻同类步骤" : "当前无相邻同类步骤可合并"}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 transition-colors",
                mergeAdjacent
                  ? "border-primary/35 bg-primary/10 text-primary"
                  : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
              )}
            >
              <Layers className="size-2.5" />
              合并同类
            </button>
            {commonPrefix && (
              <button
                type="button"
                aria-pressed={hideCommonPrefix}
                onClick={() => setHideCommonPrefix((value) => !value)}
                title="隐藏或还原步骤中的公共路径前缀"
                className={cn(
                  "rounded-md border px-1.5 py-0.5 transition-colors",
                  hideCommonPrefix
                    ? "border-primary/35 bg-primary/10 text-primary"
                    : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
                )}
              >
                省略前缀
              </button>
            )}
            <button
              type="button"
              aria-pressed={showRawName}
              onClick={() => setShowRawName((value) => !value)}
              title="在展示名称旁显示底层原始工具名"
              className={cn(
                "rounded-md border px-1.5 py-0.5 transition-colors",
                showRawName
                  ? "border-primary/35 bg-primary/10 text-primary"
                  : "border-border/60 bg-background/60 text-muted-foreground hover:text-foreground",
              )}
            >
              原始名
            </button>
          </div>
        </div>
      )}

      {expanded ? (
        <ul className="mt-1 space-y-1">
          {displayItems.map((entry) =>
            entry.kind === "group" ? (
              <StepGroupRow
                key={entry.key}
                toolName={entry.toolName}
                items={entry.items}
                activePrefix={activePrefix}
                showRawName={showRawName}
              />
            ) : (
              <StepRow
                key={entry.key}
                step={entry.item.step}
                index={entry.item.index}
                allowDetailToggle
                activePrefix={activePrefix}
                showRawName={showRawName}
              />
            ),
          )}
        </ul>
      ) : (
        attentionRows.length > 0 && (
          <ul className="mt-1.5 space-y-1.5 border-t border-border/60 pt-1.5">
            {attentionRows.map(({ step, index }) => (
              <StepRow
                key={`${step.id}-${index}`}
                step={step}
                index={index}
                allowDetailToggle={false}
                activePrefix={null}
                showRawName={false}
              />
            ))}
          </ul>
        )
      )}
    </div>
  );
}
