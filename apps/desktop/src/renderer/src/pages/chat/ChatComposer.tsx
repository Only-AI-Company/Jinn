import { ArrowUp, Check, ChevronDown, Paperclip, RotateCw, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import type { ChatResource } from "@shared/chatResource";
import type { QueuedDraftMessage } from "@/store/chatSlice";
import type { PartnerConfig } from "@shared/domain";
import { findModeOption, findModelOption } from "@shared/acpSessionConfig";
import { THINKING_LEVEL_LABELS, THINKING_LEVEL_VALUES, type ThinkingLevelValue } from "@shared/thinkingLevels";
import { isModelOffered } from "@/components/domains/ModelSelectPill";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
// The app's picker with each provider's logo in front of its models (optional: no icon, no mark).
import { ProviderIconModelSelectPill as ModelSelectPill } from "@/components/domains/provider-icons";
import { ResourceStrip } from "@/components/domains/ResourceCard";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";
import { useAppStore } from "@/store/useAppStore";
import { ComposerTriggerMenu } from "./ComposerTriggerMenu";
import { useComposerTriggers } from "./useComposerTriggers";
import { useResourceCollector } from "./useResourceCollector";
import { PermissionModePill } from "./PermissionModePill";
import { QueuedDraftsTray } from "./QueuedDraftsTray";
import { WorkspacePicker } from "./WorkspacePicker";

/** Borderless ghost control grammar shared by every control on the Composer toolbar. */
const COMPOSER_PILL_CLASS =
  "h-7 rounded-full border-0 bg-transparent px-2 text-xs font-medium text-muted-foreground shadow-none hover:bg-accent/80 hover:text-foreground";

const NO_RESOURCES: readonly ChatResource[] = [];
const NO_QUEUED_DRAFTS: readonly QueuedDraftMessage[] = [];
/** The sentinel for "no pick": the turn follows the model's and the task's own order. */
const THINKING_AUTO = "__auto__";

/** The draft grows to this height, then scrolls inside; a long message stays editable in place. */
const MAX_TEXTAREA_HEIGHT = 180;

/** 「上次探测于」 reads as a rough age, not a clock time: granularity follows the distance. */
function relativeProbedAt(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "未知时间";
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(at).toLocaleDateString();
}

export interface ChatComposerProps {
  readonly threadId: string;
  readonly partnerId: string | undefined;
  /** Every directory this conversation may use, in order; the first is the working directory. */
  readonly workspacePaths: readonly string[];
  readonly isStreaming: boolean;
  /** True before the first message is sent: shows the partner picker strip above the composer. */
  readonly canSwitchPartner?: boolean;
  readonly onSwitchPartner?: (partner: PartnerConfig) => void;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** A resource chip was clicked while still in the composer. */
  readonly onOpenResource: (resource: ChatResource) => void;
  /** The user just sent; the page uses it to keep the timeline pinned to the new message. */
  readonly onSend: () => void;
}

/**
 * The message composer. Sending hands the draft over and returns at once — the chips and the text
 * clear on acceptance, not when the model finishes, and progress shows on the timeline above.
 */
export function ChatComposer({
  threadId,
  partnerId,
  workspacePaths,
  isStreaming,
  canSwitchPartner = false,
  onSwitchPartner,
  textareaRef,
  onOpenResource,
  onSend,
}: ChatComposerProps): ReactElement {
  const draft = useAppStore((s) => s.draftsByThread[threadId] ?? "");
  const draftResources = useAppStore((s) => s.draftResourcesByThread[threadId]) ?? NO_RESOURCES;
  const queuedDrafts = useAppStore((s) => s.queuedDraftsByThread[threadId]) ?? NO_QUEUED_DRAFTS;
  const queueDispatching = useAppStore((s) => Boolean(s.queuedDispatchingByThread[threadId]));
  const turnBusy = isStreaming || queueDispatching;
  const models = useAppStore((s) => s.models);
  const partners = useAppStore((s) => s.partners);
  const defaultModel = useAppStore((s) => s.config?.activeModel ?? null);
  const currentPartner = partners.find((partner) => partner.id === partnerId) ?? null;
  const isExternalDirectChat = currentPartner !== null && currentPartner.runtime !== "pi-session";
  const isAcpDirectChat = currentPartner?.runtime === "acp";
  const switchablePartners = partners
    .filter((partner) => partner.enabled)
    .sort((a, b) => Number(b.role === "boss") - Number(a.role === "boss"));
  const rawPartnerModel = currentPartner?.model ?? null;
  // An ACP partner's model addresses the ACP session (`provider:"acp"`), not a Pi model: it is
  // invisible to this Pi-side picker, and the host treats it the same way when resolving a turn.
  const partnerModel = rawPartnerModel && rawPartnerModel.provider !== "acp" ? rawPartnerModel : null;
  const pickedModel = useAppStore((s) => s.modelPickByThread[threadId] ?? null);
  const pickModel = useAppStore((s) => s.pickModel);
  const acpModeOverride = useAppStore((s) => s.acpModeOverrideByThread[threadId] ?? null);
  const partnerAcpModelId = useAppStore((s) => (currentPartner ? (s.acpModelPickByPartner[currentPartner.id] ?? null) : null));
  const partnerAcpMode = useAppStore((s) => (currentPartner ? (s.acpModePickByPartner[currentPartner.id] ?? null) : null));
  const setAcpModeOverride = useAppStore((s) => s.setAcpModeOverride);
  const acpProbe = useAppStore((s) => (currentPartner ? s.acpProbeByPartner[currentPartner.id] : undefined));
  const acpProbeAt = useAppStore((s) => (currentPartner ? s.acpProbeAtByPartner[currentPartner.id] : undefined));
  const acpProbeLoading = useAppStore((s) =>
    currentPartner ? Boolean(s.acpProbeLoadingByPartner[currentPartner.id]) : false,
  );
  const probePartnerSessionConfig = useAppStore((s) => s.probePartnerSessionConfig);
  const loadCachedProbe = useAppStore((s) => s.loadCachedProbe);
  const [acpMenu, setAcpMenu] = useState<"model" | "mode" | null>(null);
  const acpMenuRef = useRef<HTMLDivElement>(null);
  useOverlayGuard(acpMenu !== null);
  const thinkingPick = useAppStore((s) => s.thinkingPickByThread[threadId] ?? null);
  const pickThinking = useAppStore((s) => s.pickThinking);
  const setDraft = useAppStore((s) => s.setDraft);
  const addDraftReference = useAppStore((s) => s.addDraftReference);
  const removeDraftResource = useAppStore((s) => s.removeDraftResource);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const queueDraftMessage = useAppStore((s) => s.queueDraftMessage);
  const editQueuedDraftMessage = useAppStore((s) => s.editQueuedDraftMessage);
  const sendQueuedDraftMessage = useAppStore((s) => s.sendQueuedDraftMessage);
  const stopThread = useAppStore((s) => s.stopThread);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const triggers = useComposerTriggers({ activeThreadId: threadId, partnerId });
  const { staging, collectFiles } = useResourceCollector();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const thinkingGroupRef = useRef<HTMLDivElement>(null);
  const [thinkingCollapsed, setThinkingCollapsed] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // The model picker covers the native browser view while open; an unmount releases on its own.
  useOverlayGuard(modelPickerOpen);

  useEffect(() => {
    if (!isAcpDirectChat || !currentPartner) return;
    // Mounting reads the persisted answer only; opening an agent process is always an explicit click.
    void loadCachedProbe(currentPartner.id);
  }, [isAcpDirectChat, currentPartner, loadCachedProbe]);

  useEffect(() => {
    if (acpMenu === null) return;
    const onPointerDown = (event: MouseEvent): void => {
      if (acpMenuRef.current && !acpMenuRef.current.contains(event.target as Node)) {
        setAcpMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setAcpMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [acpMenu]);

  const acpModelOption = acpProbe ? findModelOption(acpProbe.options) : null;
  const acpModeOption = acpProbe ? findModeOption(acpProbe.options) : null;
  const acpModelChoices = acpModelOption?.choices ?? [];
  const acpModeChoices =
    acpModeOption?.choices && acpModeOption.choices.length > 0
      ? acpModeOption.choices.map((c) => ({ value: c.value, label: c.name }))
      : (acpProbe?.modes ?? []).map((m) => ({ value: m.id, label: m.name }));
  const activeAcpModelId =
    pickedModel?.provider === "acp"
      ? pickedModel.modelId
      : partnerAcpModelId
        ?? (rawPartnerModel?.provider === "acp" ? rawPartnerModel.modelId : null);
  const activeAcpMode = acpModeOverride ?? partnerAcpMode ?? currentPartner?.acpMode ?? null;

  // The model this conversation runs on, in the main process's order of precedence: chosen here,
  // the partner's own model, the app-wide default.
  const activeModel = pickedModel ?? partnerModel ?? defaultModel;
  // The active model's own declared thinking levels; a model without reasoning offers no picker.
  const activeModelLevels = activeModel
    ? models.find((m) => m.provider === activeModel.provider && m.modelId === activeModel.modelId)?.thinkingLevels
    : undefined;
  const pickableLevels = (activeModelLevels ?? []).filter((level): level is ThinkingLevelValue =>
    (THINKING_LEVEL_VALUES as readonly string[]).includes(level),
  );
  // A pick the current model does not name is shown as 自动: a pill with no matching item reads blank.
  const shownThinkingPick = thinkingPick !== null && (pickableLevels as readonly string[]).includes(thinkingPick) ? thinkingPick : null;
  const hasEnabledOrAuthModel = models.some((m) => m.enabled || m.hasAuth);
  // Models are configured but none is chosen: the main process would refuse Pi turns, so Send waits.
  // External direct-chat partners use their own runtime model, not Jinn's Pi model list.
  const modelMissing = !isExternalDirectChat && hasEnabledOrAuthModel && !isModelOffered(models, activeModel);
  const canSend = !staging && !modelMissing && (Boolean(draft.trim()) || draftResources.length > 0);

  // Two lines at rest, then as tall as the draft needs — up to a ceiling, after which it scrolls.
  const resizeTextarea = useCallback((): void => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const style = window.getComputedStyle(el);
    const lineHeight = Number.parseFloat(style.lineHeight) || 21;
    const padding = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    const minHeight = Math.ceil(lineHeight * 2 + padding);
    const height = Math.min(Math.max(el.scrollHeight, minHeight), MAX_TEXTAREA_HEIGHT);
    el.style.height = `${height}px`;
    el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? "auto" : "hidden";
  }, [textareaRef]);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [draft, resizeTextarea]);

  useEffect(() => {
    const target = textareaRef.current?.parentElement;
    if (!target) return;
    // Wrapping changes with the column (workbench open/closed, window resize), not only with text.
    const observer = new ResizeObserver(() => resizeTextarea());
    observer.observe(target);
    return () => observer.disconnect();
  }, [resizeTextarea, textareaRef]);

  const handleSend = (): void => {
    if (!canSend) return;
    triggers.close();
    if (turnBusy) {
      queueDraftMessage(threadId);
      return;
    }
    onSend();
    void sendMessage(threadId, draft);
  };

  const handleSendQueued = (messageId: string): void => {
    onSend();
    triggers.close();
    void sendQueuedDraftMessage(threadId, messageId);
  };

  const handleEditQueued = (messageId: string): void => {
    editQueuedDraftMessage(threadId, messageId);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const applyTriggerItem = (item: (typeof triggers.items)[number]): void => {
    if (item.immediateAction) {
      triggers.close();
      item.immediateAction();
      return;
    }
    if (!triggers.match) return;
    const { startIndex, endIndex } = triggers.match;
    setDraft(threadId, `${draft.slice(0, startIndex)}${item.insertText}${draft.slice(endIndex)}`);
    // The label is what the person edits; the address survives until send even if the target renames.
    if (item.ref) addDraftReference(threadId, { text: item.insertText.trimEnd(), ref: item.ref });
    triggers.close();
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        const pos = startIndex + item.insertText.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  return (
    <div className="shrink-0 px-6 pt-1 pb-4">
      <div className="mx-auto flex w-full max-w-[720px] flex-col">
        {canSwitchPartner && onSwitchPartner && switchablePartners.length > 1 && !triggers.match && (
          <div
            role="radiogroup"
            aria-label="选择本次对话的伙伴"
            className="mb-2 flex flex-wrap items-center gap-1.5 px-1"
          >
            {switchablePartners.map((partner) => {
              const selected = (partnerId ?? "boss") === partner.id;
              return (
                <button
                  key={partner.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  title={partner.description || partner.name}
                  onClick={() => onSwitchPartner(partner)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs transition-colors",
                    selected
                      ? "bg-primary/12 font-medium text-foreground ring-1 ring-primary/35"
                      : "bg-surface-recessed/70 text-muted-foreground hover:bg-accent/75 hover:text-foreground",
                  )}
                >
                  <OwlAvatar avatar={partner.avatar} size="xs" className="size-4" />
                  <span className="max-w-28 truncate">{partner.name}</span>
                </button>
              );
            })}
          </div>
        )}
        {triggers.match && (
          <ComposerTriggerMenu
            kind={triggers.match.kind}
            items={triggers.items}
            activeIndex={triggers.index}
            onSelect={applyTriggerItem}
            onHover={triggers.hover}
          />
        )}
        <QueuedDraftsTray
          items={queuedDrafts}
          dispatching={queueDispatching}
          onEdit={handleEditQueued}
          onSendNow={handleSendQueued}
        />
        <div
          data-testid="composer-input-card"
          className="flex w-full flex-col rounded-2xl bg-surface-recessed/85 p-2.5 shadow-floating ring-1 ring-border/70"
        >
          {draftResources.length > 0 && (
            <div className="mb-1.5 px-0.5">
              <ResourceStrip
                resources={draftResources}
                onOpen={onOpenResource}
                onRemove={(resource) => removeDraftResource(threadId, resource.id)}
              />
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            aria-label="选择要附带的文件"
            onChange={(e) => {
              if (e.target.files) collectFiles(threadId, e.target.files);
              e.target.value = "";
            }}
          />
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => {
              setDraft(threadId, e.target.value);
              triggers.detect(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            // The menu belongs to the caret: it goes when the caret does. (Its items keep the focus on press.)
            onBlur={triggers.close}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files);
              if (files.length > 0) {
                e.preventDefault();
                collectFiles(threadId, files);
              }
            }}
            onKeyDown={(e) => {
              if (triggers.match && triggers.items.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  triggers.move(1);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  triggers.move(-1);
                  return;
                }
                if ((e.key === "Enter" || e.key === "Tab") && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  const chosen = triggers.items[triggers.index] ?? triggers.items[0];
                  if (chosen) applyTriggerItem(chosen);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  triggers.close();
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSend();
              }
            }}
            rows={2}
            placeholder={
              turnBusy
                ? "正在执行——回车加入等待区；需要插话时从等待区点「立即发送」…"
                : isExternalDirectChat && currentPartner
                  ? `直接与 ${currentPartner.name} 对话…（Enter 发送，Shift+Enter 换行）`
                  : "输入指令、@伙伴、/技能、#目标或粘贴图片/文档…（Enter 发送，Shift+Enter 换行）"
            }
            className="w-full resize-none bg-transparent px-1.5 py-1 text-[13px] leading-relaxed text-foreground outline-none placeholder:text-muted-foreground"
          />

          <div className="mt-1.5 flex items-center justify-between gap-2 pt-1.5">
            {/* Left: the context selectors (workspace directories + runtime-specific controls) */}
            <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5">
              <WorkspacePicker threadId={threadId} workspacePaths={workspacePaths} />

              {!isExternalDirectChat && (
                <PermissionModePill key={threadId} threadId={threadId} className={COMPOSER_PILL_CLASS} />
              )}

              {/* The ACP entry stays visible with no stored answer: its menu is where probing starts. */}
              {isAcpDirectChat && currentPartner && (
                <div ref={acpMenuRef} className="relative flex min-w-0 items-center gap-1">
                  <button
                    type="button"
                    aria-label="ACP 模型"
                    aria-expanded={acpMenu === "model"}
                    onClick={() => setAcpMenu((cur) => (cur === "model" ? null : "model"))}
                    className={cn(
                      COMPOSER_PILL_CLASS,
                      "inline-flex min-w-0 cursor-pointer items-center gap-1 bg-surface-recessed/70 px-2.5",
                      acpMenu === "model" && "bg-accent/90 text-foreground",
                    )}
                  >
                    <span className="max-w-36 truncate">
                      {acpModelChoices.find((c) => c.value === activeAcpModelId)?.name
                        ?? activeAcpModelId
                        ?? (acpProbe ? "模型：跟随代理" : "模型：未探测")}
                    </span>
                    <ChevronDown className="size-3 shrink-0 opacity-70" />
                  </button>

                  {(acpModeChoices.length > 0 || activeAcpMode !== null) && (
                    <button
                      type="button"
                      aria-label="ACP 会话模式"
                      aria-expanded={acpMenu === "mode"}
                      onClick={() => setAcpMenu((cur) => (cur === "mode" ? null : "mode"))}
                      className={cn(
                        COMPOSER_PILL_CLASS,
                        "inline-flex min-w-0 cursor-pointer items-center gap-1 bg-surface-recessed/70 px-2.5",
                        acpMenu === "mode" && "bg-accent/90 text-foreground",
                      )}
                    >
                      <span className="max-w-32 truncate">
                        {acpModeChoices.find((c) => c.value === activeAcpMode)?.label
                          ?? activeAcpMode
                          ?? "模式：跟随代理"}
                      </span>
                      <ChevronDown className="size-3 shrink-0 opacity-70" />
                    </button>
                  )}

                  {acpMenu !== null && (
                    <div
                      role="menu"
                      className="absolute bottom-full left-0 z-30 mb-1.5 min-w-52 rounded-xl border border-border/80 bg-popover/95 p-1 text-xs text-popover-foreground shadow-floating backdrop-blur-md"
                    >
                      {acpMenu === "model" ? (
                        acpModelChoices.length > 0 ? (
                          acpModelChoices.map((choice) => {
                            const selected = choice.value === activeAcpModelId;
                            return (
                              <button
                                key={choice.value}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                onClick={() => {
                                  void pickModel(threadId, { provider: "acp", modelId: choice.value });
                                  setAcpMenu(null);
                                }}
                                className={cn(
                                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-accent/70",
                                  selected && "bg-accent/60 font-medium text-foreground",
                                )}
                              >
                                <span className="truncate">{choice.name}</span>
                                {selected && <Check className="size-3.5 shrink-0" />}
                              </button>
                            );
                          })
                        ) : (
                          <div className="px-2.5 py-1.5">
                            <p className="text-xs font-medium text-foreground">
                              {acpProbe ? "该代理未提供模型选项" : "尚未探测模型列表"}
                            </p>
                            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                              {acpProbe
                                ? "会话按代理当前默认模型运行；可点下方按钮重新读取。"
                                : "探测会启动一次该 Agent 并立即关闭，只读取它提供的模型清单，不会发送消息。"}
                            </p>
                          </div>
                        )
                      ) : (
                        <>
                          {(acpModeOverride !== null || partnerAcpMode !== null) && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setAcpModeOverride(threadId, null);
                                setAcpMenu(null);
                              }}
                              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
                            >
                              <span>清除模式覆盖（跟随代理）</span>
                            </button>
                          )}
                          {acpModeChoices.map((choice) => {
                            const selected = choice.value === activeAcpMode;
                            return (
                              <button
                                key={choice.value}
                                type="button"
                                role="menuitemradio"
                                aria-checked={selected}
                                onClick={() => {
                                  setAcpModeOverride(threadId, choice.value);
                                  setAcpMenu(null);
                                }}
                                className={cn(
                                  "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-accent/70",
                                  selected && "bg-accent/60 font-medium text-foreground",
                                )}
                              >
                                <span className="truncate">{choice.label}</span>
                                {selected && <Check className="size-3.5 shrink-0" />}
                              </button>
                            );
                          })}
                        </>
                      )}
                      <div className="my-1 h-px bg-border/60" />
                      {acpProbeAt && (
                        <p className="px-2.5 pb-1 text-[11px] text-muted-foreground">
                          上次探测于 {relativeProbedAt(acpProbeAt)}
                        </p>
                      )}
                      <button
                        type="button"
                        disabled={acpProbeLoading}
                        onClick={() => {
                          void probePartnerSessionConfig(currentPartner.id, true);
                        }}
                        className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground disabled:opacity-50"
                      >
                        <RotateCw className={cn("size-3", acpProbeLoading && "animate-spin")} />
                        <span>{acpProbe ? "同步模型列表" : "探测模型列表"}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {isAcpDirectChat && acpProbeLoading && (
                <span className="text-[11px] text-muted-foreground">探测配置…</span>
              )}

              {!isExternalDirectChat && (
                hasEnabledOrAuthModel ? (
                  <ModelSelectPill
                    models={models}
                    value={activeModel}
                    onChange={(model) => void pickModel(threadId, model)}
                    onOpenChange={setModelPickerOpen}
                    triggerClassName={COMPOSER_PILL_CLASS}
                  />
                ) : (
                  <Button
                    variant="ghost"
                    size="xs"
                    className={COMPOSER_PILL_CLASS}
                    onClick={() => openSettingsTab("models")}
                  >
                    配置模型
                  </Button>
                )
              )}

              {!isExternalDirectChat && pickableLevels.length > 0 && (
                <div
                  ref={thinkingGroupRef}
                  role="radiogroup"
                  aria-label="思考档位（悬浮展开，单击切换）"
                  onMouseEnter={() => setThinkingCollapsed(false)}
                  onMouseLeave={() => {
                    setThinkingCollapsed(true);
                    const active = document.activeElement as HTMLElement | null;
                    if (active && thinkingGroupRef.current?.contains(active)) {
                      active.blur();
                    }
                  }}
                  className={cn(
                    "group/think flex h-7 shrink-0 items-center rounded-full bg-transparent px-0.5 transition-colors hover:bg-accent/60",
                    thinkingCollapsed && "pointer-events-none",
                  )}
                >
                  {[
                    { value: THINKING_AUTO, label: "自动" },
                    ...pickableLevels
                      .filter((level) => level !== "off")
                      .map((level) => ({ value: level, label: THINKING_LEVEL_LABELS[level] })),
                  ].map((segment) => {
                    const selected = (shownThinkingPick ?? THINKING_AUTO) === segment.value;
                    return (
                      <button
                        key={segment.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        title={`思考：${segment.label}`}
                        onClick={(event) => {
                          pickThinking(threadId, segment.value === THINKING_AUTO ? null : segment.value);
                          event.currentTarget.blur();
                          setThinkingCollapsed(true);
                        }}
                        className={cn(
                          "pointer-events-auto h-6 cursor-pointer rounded-full text-xs font-medium transition-[max-width,padding,opacity,background-color,color] duration-150 ease-out",
                          selected
                            ? "bg-accent/90 px-2 text-foreground"
                            : cn(
                                "max-w-0 overflow-hidden whitespace-nowrap px-0 text-muted-foreground opacity-0",
                                !thinkingCollapsed &&
                                  "group-hover/think:ml-0.5 group-hover/think:max-w-20 group-hover/think:px-2 group-hover/think:opacity-100 group-focus-visible/think:ml-0.5 group-focus-visible/think:max-w-20 group-focus-visible/think:px-2 group-focus-visible/think:opacity-100",
                                "hover:text-foreground",
                              ),
                        )}
                      >
                        {segment.label}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right: function actions (attach file/image, stop, send) */}
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                variant="ghost"
                size="xs"
                title="上传图片、文档或代码文件（也支持直接粘贴）"
                aria-label="上传附件"
                onClick={() => fileInputRef.current?.click()}
                className="h-7 rounded-full px-2 text-muted-foreground hover:text-foreground"
              >
                <Paperclip className="size-3.5 shrink-0" />
              </Button>
              {isStreaming && (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label="停止执行"
                  title="停止执行"
                  className="size-7 rounded-full border-border/80 bg-background/80 text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => void stopThread(threadId)}
                >
                  <Square className="size-3 fill-current" />
                </Button>
              )}
              {(!isStreaming || canSend) && (
                <Button
                  type="button"
                  size="icon-sm"
                  variant={turnBusy ? "outline" : "default"}
                  disabled={!canSend}
                  aria-label={
                    staging
                      ? "正在解析附件"
                      : modelMissing
                        ? "先选择模型再发送"
                        : turnBusy
                          ? "加入等待区"
                          : "发送指令"
                  }
                  title={
                    staging
                      ? "正在解析附件，请稍候…"
                      : modelMissing
                        ? "先在下方选择一个模型，再发送"
                        : turnBusy
                          ? "加入等待区"
                          : "发送指令"
                  }
                  className={cn(
                    "size-7 rounded-full",
                    staging && "animate-pulse cursor-wait",
                    turnBusy && "border-border/80 bg-background/80 text-foreground hover:bg-accent",
                  )}
                  onClick={handleSend}
                >
                  <ArrowUp className="size-3.5" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
