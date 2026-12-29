import { Check, Copy, FilePenLine, Loader2, Mail, Settings2, Tag } from "lucide-react";
import { isValidElement, useEffect, useMemo, useState, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

const GMAIL_DRAFT_LANG_RE = /\blanguage-gmail-draft\b/i;
const GMAIL_EXTENSION_ID = "@jinn/pi-ext-gmail";
const EMPTY_ACCOUNT = "__none__";

export interface GmailDraftPayload {
  readonly to: string;
  readonly cc: string;
  readonly label: string;
  readonly account: string;
  readonly subject: string;
  readonly body: string;
  readonly threadId?: string;
  readonly replyToMessageId?: string;
}

export interface ConnectedGmailAccount {
  readonly email: string;
  readonly label: string;
}

export interface GmailAccountResolution {
  readonly selectedEmail: string;
  readonly error: string | null;
}

/**
 * Resolves a draft's requested account/label strictly against connected Gmail accounts:
 * - Single account: locks to that email unless the draft explicitly asks for a different account.
 * - Multiple accounts: never defaults to the first slot; requires an unambiguous email or label match.
 */
export function resolveGmailAccountSelection(
  accounts: readonly ConnectedGmailAccount[],
  requestedAccount: string,
  requestedLabel = "",
): GmailAccountResolution {
  if (accounts.length === 0) {
    return { selectedEmail: "", error: "尚未连接 Gmail 账号。" };
  }
  const req = requestedAccount.trim();
  const reqLower = req.toLowerCase();
  const matchToken = (tokenLower: string): readonly ConnectedGmailAccount[] => {
    const byEmail = accounts.filter((a) => a.email.trim().toLowerCase() === tokenLower);
    if (byEmail.length > 0) return byEmail;
    return accounts.filter((a) => a.label.trim().toLowerCase() === tokenLower);
  };

  if (reqLower) {
    const hits = matchToken(reqLower);
    if (hits.length === 1) return { selectedEmail: hits[0]!.email, error: null };
    if (hits.length > 1) {
      return { selectedEmail: "", error: `发件身份「${req}」匹配到多个已连接账号，请手动选择准确邮箱。` };
    }
    return { selectedEmail: "", error: `草稿指定的发件身份「${req}」未连接或已断开，请先核对并手动选择。` };
  }

  if (accounts.length === 1) {
    return { selectedEmail: accounts[0]!.email, error: null };
  }

  const labelLower = requestedLabel.trim().toLowerCase();
  if (labelLower) {
    const labelHits = accounts.filter((a) => a.label.trim().toLowerCase() === labelLower);
    if (labelHits.length === 1) return { selectedEmail: labelHits[0]!.email, error: null };
    if (labelHits.length > 1) {
      return { selectedEmail: "", error: `标签「${requestedLabel.trim()}」匹配到多个账号，请手动选择发件邮箱。` };
    }
  }
  return { selectedEmail: "", error: "已连接多个 Gmail 账号，请先显式选择发件邮箱。" };
}

/** Extracts raw text when a `<pre>` wraps a fenced `gmail-draft` block. */
export function extractGmailDraftBlock(children: ReactNode): string | null {
  if (!isValidElement(children)) return null;
  const props = children.props as { readonly className?: unknown; readonly children?: unknown };
  const className = typeof props.className === "string" ? props.className : "";
  if (!GMAIL_DRAFT_LANG_RE.test(className)) return null;
  return typeof props.children === "string" ? props.children : "";
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Parses a `gmail-draft` block from either JSON or header-style key/value text
 * (`to: ...\nsubject: ...\n\nbody...`), degrading gracefully while streaming.
 */
export function parseGmailDraft(raw: string): GmailDraftPayload {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { to: "", cc: "", label: "", account: "", subject: "", body: "" };
  }
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return {
          to: asText(obj.to),
          cc: asText(obj.cc),
          label: asText(obj.label ?? obj.tag),
          account: asText(obj.account ?? obj.from),
          subject: asText(obj.subject ?? obj.title),
          body: typeof obj.body === "string" ? obj.body : typeof obj.content === "string" ? obj.content : "",
          threadId: asText(obj.threadId) || undefined,
          replyToMessageId: asText(obj.replyToMessageId) || undefined,
        };
      }
    } catch {
      // Fall through to header/line parser while JSON is still streaming or malformed.
    }
  }

  let to = "";
  let cc = "";
  let label = "";
  let account = "";
  let subject = "";
  const bodyLines: string[] = [];
  let inBody = false;

  for (const line of trimmed.split(/\r?\n/u)) {
    if (!inBody) {
      if (line.trim() === "") {
        inBody = true;
        continue;
      }
      const match = /^([a-zA-Z_-]+)\s*:\s*(.*)$/u.exec(line);
      if (match) {
        const key = match[1]!.toLowerCase();
        const val = match[2]!.trim();
        if (key === "to") { to = val; continue; }
        if (key === "cc") { cc = val; continue; }
        if (key === "label" || key === "tag") { label = val; continue; }
        if (key === "account" || key === "from") { account = val; continue; }
        if (key === "subject" || key === "title") { subject = val; continue; }
        if (key === "body" || key === "content") {
          inBody = true;
          if (val) bodyLines.push(val);
          continue;
        }
      }
      inBody = true;
    }
    bodyLines.push(line);
  }
  return { to, cc, label, account, subject, body: bodyLines.join("\n").trim() };
}

export function GmailDraftCard({ raw }: { readonly raw: string }): ReactElement {
  const initial = useMemo(() => parseGmailDraft(raw), [raw]);
  const setPage = useAppStore((s) => s.setPage);
  const setSettingsTab = useAppStore((s) => s.setSettingsTab);

  const [dirty, setDirty] = useState(false);
  const [to, setTo] = useState(initial.to);
  const [cc, setCc] = useState(initial.cc);
  const [showCc, setShowCc] = useState(Boolean(initial.cc));
  const [label, setLabel] = useState(initial.label);
  const [account, setAccount] = useState(initial.account);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.body);

  const [accounts, setAccounts] = useState<readonly ConnectedGmailAccount[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"draft" | null>(null);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Sync parsed fields while the model is still streaming until the user edits.
  useEffect(() => {
    if (dirty) return;
    setTo(initial.to);
    setCc(initial.cc);
    if (initial.cc) setShowCc(true);
    setLabel(initial.label);
    setSubject(initial.subject);
    setBody(initial.body);
  }, [initial, dirty]);

  useEffect(() => {
    let active = true;
    const api = getJinnApi();
    if (!api || typeof api.settings.listExtensionConfigs !== "function") {
      setAccountsLoaded(true);
      return;
    }
    void api.settings
      .listExtensionConfigs()
      .then((panels) => {
        if (!active) return;
        const gmailPanel = panels.find((p) => p.extensionId === GMAIL_EXTENSION_ID);
        const rawList = gmailPanel?.status.values.connectedAccounts;
        if (typeof rawList === "string") {
          try {
            const parsed = JSON.parse(rawList) as unknown;
            if (Array.isArray(parsed)) {
              const valid = parsed.filter(
                (item): item is ConnectedGmailAccount =>
                  Boolean(item && typeof item === "object" && typeof (item as ConnectedGmailAccount).email === "string"),
              );
              setAccounts(valid);
              const resolved = resolveGmailAccountSelection(valid, initial.account, initial.label);
              setAccount(resolved.selectedEmail);
              setAccountError(resolved.error);
            }
          } catch {
            // Ignore malformed account metadata.
          }
        }
      })
      .catch(() => {
        if (active) setAccountError("读取 Gmail 账号列表失败，请稍后重试。");
      })
      .finally(() => {
        if (active) setAccountsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [initial.account, initial.label]);

  const connected = accounts.length > 0;
  const effectiveAccount = accounts.some((a) => a.email === account) ? account : "";

  const markDirty = (): void => {
    if (!dirty) setDirty(true);
  };

  const handleSaveDraft = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || busy) return;
    if (!effectiveAccount) {
      toast.error(accountError ?? "请先选择有效的发件 Gmail 账号。");
      return;
    }
    if (!to.trim()) {
      toast.error("请先填写收件人邮箱。");
      return;
    }
    if (!subject.trim() && !initial.replyToMessageId && !initial.threadId) {
      toast.error("请先填写邮件主题。");
      return;
    }
    setBusy("draft");
    try {
      const res = await api.settings.runExtensionAction(GMAIL_EXTENSION_ID, "create_draft", {
        to: to.trim(),
        cc: cc.trim(),
        subject: subject.trim(),
        body,
        account: effectiveAccount,
        ...(initial.threadId ? { threadId: initial.threadId } : {}),
        ...(initial.replyToMessageId ? { replyToMessageId: initial.replyToMessageId } : {}),
      });
      if (res.ok) {
        toast.success(res.message);
        setDraftNote(res.message);
      } else {
        toast.error(res.message);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存草稿失败，请重试。");
    } finally {
      setBusy(null);
    }
  };

  const handleCopy = (): void => {
    const text = `To: ${to}\nSubject: ${subject}\n\n${body}`;
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
        toast.success("已复制邮件内容");
      },
      () => toast.error("复制失败，请手动选中复制。"),
    );
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-2xl bg-surface-recessed/65 shadow-xs ring-1 ring-border/70">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-recessed px-3.5 py-2">
        <div className="flex items-center gap-2">
          <Mail className="size-3.5 text-primary" />
          <span className="text-xs font-semibold text-foreground">Gmail 邮件</span>
          <div className="flex items-center gap-1 rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5">
            <Tag className="size-3 text-muted-foreground" />
            <input
              type="text"
              value={label}
              placeholder="标签"
              aria-label="邮件标签"
              onChange={(e) => {
                markDirty();
                setLabel(e.target.value);
              }}
              className="w-20 bg-transparent text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex items-center gap-2">
          {accountsLoaded && connected ? (
            accounts.length > 1 ? (
              <Select
                value={effectiveAccount || EMPTY_ACCOUNT}
                onValueChange={(value) => {
                  const next = value === EMPTY_ACCOUNT ? "" : value;
                  markDirty();
                  setAccount(next);
                  setAccountError(next ? null : "请先选择发件邮箱。");
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label="选择发件 Gmail 账号"
                  className="h-6 max-w-[210px] truncate rounded-md px-2 text-[11px] shadow-none"
                >
                  <SelectValue placeholder="请选择发件邮箱…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={EMPTY_ACCOUNT}>请选择发件邮箱…</SelectItem>
                  {accounts.map((acc) => (
                    <SelectItem key={acc.email} value={acc.email}>
                      {acc.label ? `${acc.label} (${acc.email})` : acc.email}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="max-w-[220px] truncate font-mono text-[11px] text-muted-foreground">
                {accounts[0]!.label ? `${accounts[0]!.label} · ${accounts[0]!.email}` : accounts[0]!.email}
              </span>
            )
          ) : accountsLoaded ? (
            <button
              type="button"
              onClick={() => {
                setSettingsTab("plugins");
                setPage("settings");
              }}
              className="inline-flex items-center gap-1 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] text-warning hover:bg-warning/20"
            >
              <Settings2 className="size-3" />
              未连接 Gmail · 去绑定
            </button>
          ) : null}
          <Badge variant="neutral">仅存草稿</Badge>
        </div>
      </div>

      <div className="space-y-2 p-3.5">
        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0 text-[11px] text-muted-foreground">收件人</span>
          <Input
            value={to}
            placeholder="recipient@example.com"
            onChange={(e) => {
              markDirty();
              setTo(e.target.value);
            }}
            className="h-7 flex-1 font-mono text-xs"
          />
          {!showCc && (
            <button
              type="button"
              onClick={() => setShowCc(true)}
              className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
            >
              + 抄送
            </button>
          )}
        </div>

        {showCc && (
          <div className="flex items-center gap-2">
            <span className="w-12 shrink-0 text-[11px] text-muted-foreground">抄送</span>
            <Input
              value={cc}
              placeholder="可选，多个邮箱用逗号分隔"
              onChange={(e) => {
                markDirty();
                setCc(e.target.value);
              }}
              className="h-7 flex-1 font-mono text-xs"
            />
          </div>
        )}

        <div className="flex items-center gap-2">
          <span className="w-12 shrink-0 text-[11px] text-muted-foreground">主题</span>
          <Input
            value={subject}
            placeholder="邮件标题"
            onChange={(e) => {
              markDirty();
              setSubject(e.target.value);
            }}
            className="h-7 flex-1 text-xs font-medium"
          />
        </div>

        <Textarea
          value={body}
          rows={Math.min(14, Math.max(5, body.split("\n").length + 1))}
          placeholder="邮件正文…"
          onChange={(e) => {
            markDirty();
            setBody(e.target.value);
          }}
          className={cn(
            "min-h-24 bg-surface-recessed/40 text-xs leading-relaxed text-foreground shadow-none",
            "placeholder:text-muted-foreground/60",
          )}
        />

        {accountError && <p className="text-[11px] text-warning">{accountError}</p>}
        {draftNote && <p className="text-[11px] text-success">{draftNote}</p>}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button type="button" size="xs" variant="ghost" onClick={handleCopy} className="gap-1 text-muted-foreground">
            {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
            {copied ? "已复制" : "复制内容"}
          </Button>
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">直发已暂停升级 · 请先存草稿</span>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={!connected || !effectiveAccount || busy !== null}
              onClick={() => void handleSaveDraft()}
              className="gap-1"
            >
              {busy === "draft" ? <Loader2 className="size-3 animate-spin" /> : <FilePenLine className="size-3" />}
              存为草稿
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
