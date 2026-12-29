import { Check, CircleAlert, Copy, FileText, FolderPlus, Hand, Info, RotateCcw, Undo2 } from "lucide-react";
import { useState, type ReactElement, type RefObject } from "react";
import { toast } from "sonner";
import type { PartnerJobStatus, ThreadRecord } from "@shared/domain";
import type { ChatResource } from "@shared/chatResource";
import { CountdownBadge } from "@/components/domains/CountdownBadge";
import { OwlAvatar } from "@/components/domains/OwlAvatar";
import { SettledProposalList } from "@/components/domains/ProposalCard";
import { ResourceStrip } from "@/components/domains/ResourceCard";
import { SelfUpdateCard } from "@/components/domains/SelfUpdateCard";
import { StepPlayer } from "@/components/domains/StepPlayer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/datetime";
import { markdownToPlainText } from "@/lib/plainText";
import { extractQuickReplies } from "@/lib/quickReplies";
import { hasWorkspacePermissionDenial } from "@/lib/workspaceRecovery";
import type { TimelineMessage } from "@/store/chatSlice";
import { useAppStore } from "@/store/useAppStore";
import { SelectionActionBar } from "./SelectionActionBar";
import { UserMessageText } from "./UserMessageText";

const NO_RESOURCES: readonly ChatResource[] = [];

function partnerReceiptStatusVariant(status: PartnerJobStatus): "success" | "danger" | "warning" | "neutral" {
  switch (status) {
    case "completed": return "success";
    case "failed": return "danger";
    case "needs_user": return "warning";
    case "queued":
    case "running":
    case "cancelled": return "neutral";
  }
}

function partnerReceiptStatusLabel(status: PartnerJobStatus): string {
  switch (status) {
    case "queued": return "排队中";
    case "running": return "执行中";
    case "completed": return "已完成";
    case "failed": return "执行失败";
    case "cancelled": return "已取消";
    case "needs_user": return "等待确认";
  }
}

export interface ChatTimelineProps {
  readonly thread: ThreadRecord;
  readonly partnerId: string | undefined;
  readonly partnerName: string | null;
  readonly partnerAvatar: string | null | undefined;
  readonly messages: readonly TimelineMessage[];
  readonly historyLoading: boolean;
  readonly historyError: boolean;
  readonly isStreaming: boolean;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly onScroll: () => void;
  readonly onRetryHistory: () => void;
  readonly onOpenResource: (resource: ChatResource) => void;
  readonly onExplainSelection?: (quote: string, contextSnippet: string) => void;
  readonly onQuoteSelection?: (quote: string) => void;
}

function EmptyConversation({ partnerAvatar, partnerName, onPickPrompt }: {
  readonly partnerAvatar: string | null | undefined;
  readonly partnerName: string | null;
  readonly onPickPrompt: (prompt: string) => void;
}): ReactElement {
  return (
    <div className="flex flex-col items-center justify-center py-20 text-center">
      <OwlAvatar avatar={partnerAvatar} size="lg" className="mb-4 size-14 shadow-raised" />
      <h2 className="text-[17px] font-semibold tracking-tight">
        {partnerName ? `和 ${partnerName} 开始协作` : "今天想推进什么？"}
      </h2>
      <p className="mt-1.5 max-w-md text-[13px] text-muted-foreground">
        输入指令开始执行；支持用 @ 提及伙伴或浏览器身份、/ 调用技能、# 引用目标与笔记，也支持附带图片与文档。
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        {[
          "整理我的未读收件箱并给出今日优先行动",
          "用内置浏览器打开一个网页，把内容整理成要点",
          "把下面这条写进长期记忆：以后回复永远结论先行",
        ].map((prompt) => (
          <Button
            key={prompt}
            variant="outline"
            size="sm"
            onClick={() => onPickPrompt(prompt)}
            className="h-auto rounded-full px-3.5 py-1.5 text-xs font-normal text-muted-foreground hover:text-foreground"
          >
            {prompt}
          </Button>
        ))}
      </div>
    </div>
  );
}

/**
 * A notice from Jinn itself. What happened is the first line and reads strongest; what to do and what
 * is safe follow. A failure or something to look at carries a coloured mark — it must not read like
 * the healthy step card above it — and a plain notice stays quiet.
 */
function summarizeErrorText(raw: string): string {
  const withoutSymbols = raw
    .split("\n")
    .filter((line) => !/^\s*(Symbol\(|responseBody:|data:\s*\{|error:\s*\{|isRetryable:|\[cause\])/.test(line))
    .join("\n")
    .replace(/Symbol\([^)]+\)\s*:\s*[^\n]*/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const cleaned = withoutSymbols || raw.trim();
  if (cleaned.length <= 420) return cleaned;
  return `${cleaned.slice(0, 420).trimEnd()}\n…（详细堆栈已折叠）`;
}

function SystemNotice({
  message,
  actions,
}: {
  readonly message: TimelineMessage;
  readonly actions: readonly ReactElement[];
}): ReactElement {
  const tone = message.tone ?? "info";
  const displayText = tone === "info" ? message.text : summarizeErrorText(message.text);
  const lines = displayText.split("\n").filter((line) => line.trim().length > 0);
  return (
    <div role={tone === "info" ? undefined : "alert"} className="ml-9 flex flex-col gap-2 rounded-xl bg-surface-recessed/85 p-3 text-xs">
        <div className="flex items-center gap-1.5">
          {tone === "info" ? (
            <Info className="size-3.5 text-muted-foreground" />
          ) : (
            <CircleAlert className={cn("size-3.5", tone === "failure" ? "text-destructive" : "text-warning")} />
          )}
          <span className={cn("font-medium", tone === "info" ? "text-muted-foreground" : "text-foreground")}>
            {message.authorName}
          </span>
          {message.createdAt && (
            <time dateTime={message.createdAt} title={message.createdAt} className="text-[11px] tabular-nums text-muted-foreground/80">
              {formatDateTime(message.createdAt)}
            </time>
          )}
        </div>
      <div className="space-y-1">
        {lines.map((line, index) => (
          <p
            key={index}
            className={cn(
              tone !== "info" && index === 0 ? "text-foreground" : "text-muted-foreground",
              line.startsWith("具体信息：") && "font-mono text-[11px]",
            )}
          >
            {line}
          </p>
        ))}
      </div>
      {actions.length > 0 && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

/**
 * The conversation itself: history states, the messages (each with its resources and steps), the
 * handoff card, the approval cards, and — while a turn runs — the live status line.
 */
export function ChatTimeline({
  thread,
  partnerId,
  partnerName,
  partnerAvatar,
  messages,
  historyLoading,
  historyError,
  isStreaming,
  scrollRef,
  onScroll,
  onRetryHistory,
  onOpenResource,
  onExplainSelection,
  onQuoteSelection,
}: ChatTimelineProps): ReactElement {
  const setDraft = useAppStore((s) => s.setDraft);
  const partners = useAppStore((s) => s.partners);
  const updateThread = useAppStore((s) => s.updateThread);
  const sendMessage = useAppStore((s) => s.sendMessage);
  const resendMessage = useAppStore((s) => s.resendMessage);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [authorizingDir, setAuthorizingDir] = useState(false);
  const restoreMessages = useAppStore((s) => s.restoreMessages);
  const completeHandoff = useAppStore((s) => s.completeHandoff);
  const declineHandoff = useAppStore((s) => s.declineHandoff);
  const openBrowserTab = useAppStore((s) => s.openBrowserTab);
  const browserRuntime = useAppStore((s) => s.browserState.runtime);
  const handoffNotice = useAppStore((s) => s.handoffNotice);
  const handoffNotices = useAppStore((s) => s.handoffNotices);
  const activeTurnAssistantId = useAppStore((s) => s.turnByThread[thread.id]?.assistantMessageId ?? null);
  const draft = useAppStore((s) => s.draftsByThread[thread.id] ?? "");
  const draftResources = useAppStore((s) => s.draftResourcesByThread[thread.id]) ?? NO_RESOURCES;
  const workbenchOpen = useAppStore((s) => s.workbenchOpen);
  const threadHandoff =
    Object.values(handoffNotices).find((notice) => notice.threadId === thread.id) ??
    (Object.keys(handoffNotices).length === 0 && handoffNotice?.threadId === thread.id ? handoffNotice : null);
  // Sending from the card sends exactly that message; a composer holding something is left to its owner.
  const composerFree = !isStreaming && !draft.trim() && draftResources.length === 0;

  const copyAssistantText = (messageId: string, text: string): void => {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopiedId(messageId);
        setTimeout(() => setCopiedId((cur) => (cur === messageId ? null : cur)), 1500);
      },
      () => toast.error("复制失败：系统未允许访问剪贴板，请手动选中复制。"),
    );
  };

  const grantDirectoryAndContinue = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || authorizingDir) return;
    setAuthorizingDir(true);
    try {
      const conversation = await api.approvals.getConversationPermission(thread.id);
      const policy = conversation.policy;
      const access = policy.fileWriteAccess ?? { mode: "context" as const };
      if (access.mode === "full") {
        toast.info("已是全机普通文件授权。无需绑定更多项目；请核查受保护资源、系统权限或尚未更新的执行环境。");
        return;
      }
      const picked = await api.settings.pickDirectory();
      if (!picked) return;
      // Re-read after the dialog: never replace a wider grant or resurrect a revoked policy.
      const latest = await api.approvals.getPermissionPolicy();
      const currentAccess = latest.fileWriteAccess ?? { mode: "context" as const };
      if (JSON.stringify(currentAccess) !== JSON.stringify(access)) {
        toast.warning("目录授权设置在选择期间已变化，请重新检查后再试。");
        return;
      }
      if (currentAccess.mode === "directories") {
        const roots = [...new Set([...currentAccess.roots, picked])];
        const updated = await api.approvals.updatePermissionPolicy({ fileWriteAccess: { mode: "directories", roots } });
        if (updated.fileWriteAccess?.mode !== "directories" || !updated.fileWriteAccess.roots.includes(picked)) {
          throw new Error("所选目录授权未生效");
        }
      } else {
        // The legacy context policy intentionally derives its grants from bound projects.
        const current = thread.workspacePaths.length > 0 ? thread.workspacePaths : thread.workspacePath ? [thread.workspacePath] : [];
        const merged = [...new Set([...current, picked])];
        if (merged.length !== current.length) await updateThread(thread.id, { workspacePaths: merged });
      }
      const prompt = `已补充文件授权目录（${picked}），请在下一轮核验权限后接着完成刚才被拦截的步骤；不要重复已经完成的外部操作。`;
      if (composerFree) {
        await sendMessage(thread.id, prompt);
      } else {
        setDraft(thread.id, draft.trim() ? `${draft.trimEnd()}\n\n${prompt}` : prompt);
        toast.success("已补充授权目录，指令已填入输入框。");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "补充目录授权失败，请重试。");
    } finally {
      setAuthorizingDir(false);
    }
  };

  const renderMessage = (msg: TimelineMessage, index: number): ReactElement => {
    if (msg.role === "user") {
      // A message sent while the assistant was working reads differently later; mark it as that.
      const steered = msg.authorName === "你（插话）";
      return (
        <div key={msg.id} className="flex flex-col items-end gap-1.5">
          {steered && <span className="text-[11px] text-muted-foreground">插话</span>}
          <ResourceStrip resources={msg.resources ?? NO_RESOURCES} onOpen={onOpenResource} size="preview" />
          {msg.text && (
            <div data-message-body="true" className="max-w-[82%] rounded-2xl bg-surface-recessed px-4 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-foreground">
              <UserMessageText text={msg.text} />
            </div>
          )}
          {msg.createdAt && (
            <time dateTime={msg.createdAt} title={msg.createdAt} className="px-1 text-[11px] tabular-nums text-muted-foreground/80">
              {formatDateTime(msg.createdAt)}
            </time>
          )}
        </div>
      );
    }

    if (msg.role === "system") {
      const retryTarget =
        msg.retryOfMessageId && composerFree ? messages.find((m) => m.id === msg.retryOfMessageId) : undefined;
      const restoreIds = msg.restoreMessageIds;
      const actions: ReactElement[] = [];
      if (retryTarget) {
        actions.push(
          <Button key="retry" size="xs" variant="secondary" onClick={() => void resendMessage(thread.id, retryTarget)}>
            <RotateCcw className="size-3" />
            重发上一条
          </Button>,
        );
      }
      if (restoreIds) {
        actions.push(
          <Button key="restore" size="xs" variant="outline" onClick={() => restoreMessages(thread.id, restoreIds)}>
            <Undo2 className="size-3" />
            放回输入框
          </Button>,
        );
      }
      if (msg.continuePrompt && composerFree) {
        actions.push(
          <Button key="continue" size="xs" variant="secondary" onClick={() => void sendMessage(thread.id, msg.continuePrompt!)}>
            <RotateCcw className="size-3" />
            继续这一步
          </Button>,
        );
      }
      if (msg.selfUpdate) return <SelfUpdateCard key={msg.id} update={msg.selfUpdate} threadId={thread.id} />;
      return <SystemNotice key={msg.id} message={msg} actions={actions} />;
    }

    // The notice after an empty reply (stopped, failed) already says why it is empty; the line would repeat it wrongly.
    const next = messages[index + 1];
    const cutShort = next?.role === "system" && next.tone !== undefined;
    const isLatestMessage = index === messages.length - 1;
    const { body: messageBody, options: quickReplies } = msg.text
      ? extractQuickReplies(msg.text)
      : { body: "", options: [] };
    const previousUserMessage = (() => {
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = messages[i];
        if (candidate?.role === "user") return candidate;
      }
      return undefined;
    })();
    const isMessageStreaming = isStreaming && (activeTurnAssistantId ? msg.id === activeTurnAssistantId : isLatestMessage);
    const needsDirGrant = isLatestMessage && !isStreaming && hasWorkspacePermissionDenial(msg.steps);
    return (
      <div key={msg.id} className="group flex flex-col gap-1.5">
        <div className="flex items-center gap-2">
          <OwlAvatar avatar={msg.partnerId ? partners.find((partner) => partner.id === msg.partnerId)?.avatar : partnerAvatar} size="sm" />
          <span className="text-xs font-medium text-muted-foreground">{msg.partnerId ? partners.find((partner) => partner.id === msg.partnerId)?.name ?? msg.authorName : msg.authorName}</span>
          {msg.partnerReceipt && (
            <>
              <Badge variant="accent">任务回执</Badge>
              <Badge variant={partnerReceiptStatusVariant(msg.partnerReceipt.status)}>
                {partnerReceiptStatusLabel(msg.partnerReceipt.status)}
              </Badge>
            </>
          )}
        </div>
        {msg.steps && msg.steps.length > 0 && (
          <StepPlayer
            steps={msg.steps}
            turnStreaming={isMessageStreaming}
          />
        )}
        {msg.resources && msg.resources.length > 0 && (
          <div className="pl-9">
            <ResourceStrip resources={msg.resources} onOpen={onOpenResource} size="preview" align="start" />
          </div>
        )}
        {needsDirGrant && (
          <div className="ml-9 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/5 px-3 py-2 text-xs">
            <span className="text-muted-foreground">有步骤因目标目录不在实际文件授权范围内被拦截。</span>
            <Button size="xs" variant="secondary" disabled={authorizingDir} onClick={() => void grantDirectoryAndContinue()}>
              <FolderPlus className="size-3" />
              {authorizingDir ? "正在授权…" : "补充授权目录并继续"}
            </Button>
          </div>
        )}
        {(msg.text || (!isMessageStreaming && !cutShort && !(msg.steps && msg.steps.length > 0))) && (
          <div
            data-message-body="true"
            className={cn(
              "text-[13px] leading-relaxed",
              msg.partnerReceipt
                ? "ml-9 rounded-lg border border-primary/15 bg-primary/[0.025] px-3.5 py-3"
                : "pl-9",
            )}
          >
            {msg.partnerReceipt ? (
              <div className="space-y-3">
                {msg.untrustedBlocks?.map((block, blockIndex) => {
                  const partnerName = msg.partnerId
                    ? partners.find((partner) => partner.id === msg.partnerId)?.name ?? msg.partnerId
                    : null;
                  const displayContent = partnerName && msg.partnerId
                    ? block.content.replace(`伙伴：${msg.partnerId}（`, `伙伴：${partnerName}（`)
                    : block.content;
                  return (
                    <div key={`${msg.partnerReceipt?.jobId}:${blockIndex}`}>
                      {blockIndex > 0 && <div className="mb-3 border-t border-border/50" />}
                      <MarkdownContent content={displayContent} />
                    </div>
                  );
                })}
              </div>
            ) : msg.text ? (
              <>
                {messageBody && <MarkdownContent content={messageBody} />}
                {isLatestMessage && !isStreaming && quickReplies.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1.5" role="group" aria-label="快捷回复选项">
                    {quickReplies.map((option, idx) => (
                      <Button
                        key={`${option.label}-${idx}`}
                        type="button"
                        size="xs"
                        variant="outline"
                        className="h-auto rounded-full px-3 py-1 text-xs font-normal"
                        title={option.value !== option.label ? option.value : undefined}
                        onClick={() => {
                          if (composerFree) {
                            void sendMessage(thread.id, option.value);
                          } else {
                            setDraft(thread.id, draft.trim() ? `${draft.trimEnd()}\n${option.value}` : option.value);
                          }
                        }}
                      >
                        {option.label}
                      </Button>
                    ))}
                  </div>
                )}
                {msg.truncated && composerFree && (
                  <div className="mt-2.5">
                    <Button size="xs" variant="secondary" onClick={() => void sendMessage(thread.id, "继续")}>
                      <RotateCcw className="size-3" />
                      继续输出
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <span className="text-xs text-muted-foreground">（本轮未生成文字回复）</span>
            )}
          </div>
        )}
        {!isMessageStreaming && (msg.createdAt || (!msg.partnerReceipt && messageBody)) && (
          <div className="flex items-center gap-1.5 pl-9">
            {msg.createdAt && (
              <time
                dateTime={msg.createdAt}
                title={msg.createdAt}
                className="text-[11px] tabular-nums text-muted-foreground/80"
              >
                {formatDateTime(msg.createdAt)}
              </time>
            )}
            {!msg.partnerReceipt && messageBody && (
              <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => copyAssistantText(msg.id, messageBody)}
                >
                  {copiedId === msg.id ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
                  {copiedId === msg.id ? "已复制" : "复制"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  title="去掉 Markdown 与引用标记，适合直接粘贴到微信、邮件或网页表单"
                  className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => copyAssistantText(`plain:${msg.id}`, markdownToPlainText(messageBody))}
                >
                  {copiedId === `plain:${msg.id}` ? <Check className="size-3 text-success" /> : <FileText className="size-3" />}
                  {copiedId === `plain:${msg.id}` ? "已复制纯文本" : "复制纯文本"}
                </Button>
                {composerFree && previousUserMessage && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-6 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    onClick={() => void resendMessage(thread.id, previousUserMessage)}
                  >
                    <RotateCcw className="size-3" />
                    重新生成
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  // A short conversation sits just above the composer, where the next thing is typed, instead of
  // leaving the space under the header empty; a long one scrolls as before.
  const anchored = !historyLoading && messages.length > 0;

  return (
    <div ref={scrollRef} onScroll={onScroll} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-3 pb-11">
      {onExplainSelection && onQuoteSelection && (
        <SelectionActionBar
          containerRef={scrollRef}
          onExplain={onExplainSelection}
          onQuoteToInput={onQuoteSelection}
        />
      )}
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-5",
          workbenchOpen ? "max-w-[720px]" : "max-w-[840px]",
          anchored && "mt-auto",
        )}
      >
        {historyLoading ? (
          <div className="py-20 text-center text-xs text-muted-foreground">正在载入对话记录…</div>
        ) : historyError && messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
            <p className="text-xs text-destructive">对话记录载入失败：会话文件可能被移动或暂时占用。</p>
            <Button size="sm" variant="secondary" onClick={onRetryHistory}>
              重试
            </Button>
            <p className="text-[11px] text-muted-foreground">重试只读本地会话文件，不会影响已保存的数据。</p>
          </div>
        ) : messages.length === 0 ? (
          <EmptyConversation
            partnerAvatar={partnerAvatar}
            partnerName={partnerName}
            onPickPrompt={(prompt) => setDraft(thread.id, prompt)}
          />
        ) : (
          messages.map(renderMessage)
        )}

        {/* Human handoff card */}
        {threadHandoff && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-primary/40 bg-card p-4">
            <div className="flex items-start gap-2.5">
              <Hand className="mt-0.5 size-4 text-primary" />
              <div>
                <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">
                  <span>
                    {browserRuntime === "chrome-profile"
                      ? "请在已打开的独立 Chrome 登录窗口完成登录或验证"
                      : "请直接在右侧内置浏览器完成登录或验证"}
                  </span>
                  <CountdownBadge startedAt={threadHandoff.requestedAt} />
                </div>
                <p className="text-xs text-muted-foreground">{threadHandoff.reason}</p>
              </div>
            </div>
            <div className="flex shrink-0 flex-col gap-1.5">
              <Button
                size="sm"
                variant="default"
                onClick={() => void completeHandoff(threadHandoff.profileId)}
              >
                我处理好了，继续执行
              </Button>
              {browserRuntime !== "chrome-profile" && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    const api = getJinnApi();
                    if (!api) return;
                    try {
                      const existing = useAppStore
                        .getState()
                        .workbenchTabs.find((t) => t.kind === "browser" && t.profileId === threadHandoff.profileId);
                      const targetTab = existing ?? (await openBrowserTab(threadHandoff.profileId, threadHandoff.url));
                      await api.browser.popOut(targetTab.id);
                      toast.success("已放大到独立大窗；完成后点「我处理好了，继续执行」。");
                    } catch (err) {
                      toast.error(err instanceof Error ? `${err.message}。页面仍在右侧，可直接操作。` : "没能放大到独立大窗，请重试；页面仍在右侧，可直接操作。");
                    }
                  }}
                >
                  放大到独立大窗
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void declineHandoff(thread.id)}
              >
                这次不处理
              </Button>
            </div>
          </div>
        )}

        {/* Lately settled proposals stay as quiet historical lines; open ones live in the bottom DecisionDeck */}
        <SettledProposalList />
      </div>
    </div>
  );
}
