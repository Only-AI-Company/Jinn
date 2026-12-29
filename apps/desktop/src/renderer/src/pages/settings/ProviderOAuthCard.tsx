import { Check, Copy, ExternalLink, Loader2, LogIn, ShieldCheck, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ProviderOAuthMeta, ProviderOAuthSessionState } from "@shared/providers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DeleteButton } from "@/components/ui/delete-button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { getJinnApi } from "@/lib/bridge";

interface ProviderOAuthCardProps {
  readonly providerId: string;
  readonly oauth: ProviderOAuthMeta;
  readonly signedInViaOAuth: boolean;
  readonly onAuthChanged: () => Promise<void>;
}

export function ProviderOAuthCard({
  providerId,
  oauth,
  signedInViaOAuth,
  onAuthChanged,
}: ProviderOAuthCardProps): ReactElement {
  const [session, setSession] = useState<ProviderOAuthSessionState | null>(null);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [promptInput, setPromptInput] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const settledSessionRef = useRef<string | null>(null);
  const onAuthChangedRef = useRef(onAuthChanged);
  onAuthChangedRef.current = onAuthChanged;

  useEffect(() => {
    const api = getJinnApi();
    if (!api) return;
    let active = true;
    void api.providers.getOAuthState(providerId).then((initial) => {
      if (active) setSession(initial);
    });
    const unsubscribe = api.providers.onOAuthState((next) => {
      if (next.providerId !== providerId) return;
      setSession(next);
      if (next.status === "succeeded" && next.sessionId && settledSessionRef.current !== next.sessionId) {
        settledSessionRef.current = next.sessionId;
        toast.success(`已完成 ${oauth.name} 登录`);
        void onAuthChangedRef.current();
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [oauth.name, providerId]);

  const activePromptId = session?.prompt?.promptId ?? null;
  useEffect(() => {
    setPromptInput("");
  }, [activePromptId]);

  const isRunning = session?.status === "running";

  const handleStart = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || starting) return;
    setStarting(true);
    try {
      const next = await api.providers.startOAuth(providerId);
      setSession(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "启动 OAuth 登录失败，已有配置未受影响");
    } finally {
      setStarting(false);
    }
  };

  const handleCancel = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.providers.cancelOAuth(providerId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消登录失败");
    }
  };

  const handleLogout = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.providers.logout(providerId);
      toast.success("已退出订阅登录，本地 OAuth 凭据已清除");
      await onAuthChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "退出登录失败，请稍后重试");
    }
  };

  const handleSubmitPrompt = async (value: string): Promise<void> => {
    const api = getJinnApi();
    if (!api || !session?.sessionId || !session.prompt || submitting) return;
    setSubmitting(true);
    try {
      await api.providers.submitOAuthPrompt(session.sessionId, session.prompt.promptId, value);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交验证步骤失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenUrl = async (url: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    try {
      await api.providers.openOAuthUrl(url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "打开授权页失败");
    }
  };

  const handleCopyText = async (text: string, label: string, markCode = false): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      if (markCode) {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 2_000);
      }
      toast.success(`已复制${label}`);
    } catch {
      toast.error(`复制${label}失败，请手动选中复制`);
    }
  };

  const handleCopyAndOpenDevice = async (): Promise<void> => {
    if (!session?.deviceCode) return;
    await handleCopyText(session.deviceCode.userCode, "授权码", true);
    await handleOpenUrl(session.deviceCode.verificationUri);
  };

  const primaryLabel = signedInViaOAuth
    ? "重新订阅登录"
    : oauth.loginLabel?.trim() || (oauth.isSubscription ? "使用订阅账号登录" : "使用 OAuth 登录");

  return (
    <div className="space-y-3 rounded-lg border border-border bg-surface-recessed p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="size-4 text-primary" />
            <span className="text-[13px] font-medium">{oauth.name}</span>
            {oauth.isSubscription && <Badge variant="accent">订阅额度</Badge>}
            {signedInViaOAuth && <Badge variant="success">已登录</Badge>}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {signedInViaOAuth
              ? "当前使用 OAuth 订阅凭据鉴权，Token 过期时由运行时自动刷新并加密存于钥匙串。"
              : "直接登录你的官方账号复用现有订阅额度，无需额外填写 API Key。"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isRunning ? (
            <>
              <Button size="sm" variant={signedInViaOAuth ? "secondary" : "default"} disabled={starting} onClick={() => void handleStart()}>
                <LogIn className="size-3.5" />
                {starting ? "正在启动..." : primaryLabel}
              </Button>
              {signedInViaOAuth && (
                <DeleteButton size="sm" label="退出登录" onConfirm={() => void handleLogout()} />
              )}
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => void handleCancel()}>
              <X className="size-3.5" />
              取消登录
            </Button>
          )}
        </div>
      </div>

      {isRunning && session.progressMessage && (
        <div className="flex items-center gap-2 rounded-xl bg-background/85 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
          <span>{session.progressMessage}</span>
        </div>
      )}

      {isRunning && session.info && (
        <div className="space-y-1.5 rounded-xl bg-background/85 px-3 py-2 text-xs text-muted-foreground">
          <p>{session.info.message}</p>
          {session.info.links && session.info.links.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {session.info.links.map((link) => (
                <Button key={link.url} size="sm" variant="outline" onClick={() => void handleOpenUrl(link.url)}>
                  <ExternalLink className="size-3" />
                  {link.label || link.url}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}

      {isRunning && session.deviceCode && (
        <div className="space-y-2.5 rounded-xl border border-primary/30 bg-background/90 p-3">
          <div className="text-xs text-muted-foreground">请在浏览器验证页面输入下方一次性授权码：</div>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-recessed px-3 py-2">
            <code className="font-mono text-base font-semibold tracking-widest text-foreground">
              {session.deviceCode.userCode}
            </code>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="default" onClick={() => void handleCopyAndOpenDevice()}>
                <ExternalLink className="size-3.5" />
                复制授权码并打开验证页
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void handleCopyText(session.deviceCode!.userCode, "授权码", true)}
              >
                {copiedCode ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copiedCode ? "已复制" : "仅复制"}
              </Button>
            </div>
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            验证地址：{session.deviceCode.verificationUri}
          </div>
        </div>
      )}

      {isRunning && session.authUrl && (
        <div className="space-y-2 rounded-xl border border-primary/30 bg-background/90 p-3">
          <div className="text-xs text-muted-foreground">
            {session.authUrl.instructions || "系统已尝试打开浏览器授权页；如未自动弹出，请点击下方按钮打开。"}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="default" onClick={() => void handleOpenUrl(session.authUrl!.url)}>
              <ExternalLink className="size-3.5" />
              在浏览器打开授权页
            </Button>
            <Button size="sm" variant="secondary" onClick={() => void handleCopyText(session.authUrl!.url, "授权链接")}>
              <Copy className="size-3.5" />
              复制授权链接
            </Button>
          </div>
        </div>
      )}

      {isRunning && session.prompt && (
        <div className="space-y-2 rounded-xl bg-background/85 p-3">
          <div className="text-xs font-medium text-foreground">{session.prompt.message}</div>
          {session.prompt.type === "select" && session.prompt.options ? (
            <div className="flex flex-wrap gap-2">
              {session.prompt.options.map((opt) => (
                <Button
                  key={opt.id}
                  size="sm"
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => void handleSubmitPrompt(opt.id)}
                >
                  <span>{opt.label}</span>
                  {opt.description && <span className="text-[11px] text-muted-foreground">· {opt.description}</span>}
                </Button>
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[220px] flex-1">
                {session.prompt.type === "secret" ? (
                  <PasswordInput
                    value={promptInput}
                    onChange={setPromptInput}
                    placeholder={session.prompt.placeholder || "输入内容..."}
                  />
                ) : (
                  <Input
                    size="sm"
                    value={promptInput}
                    onChange={(e) => setPromptInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        const allowEmpty = session.prompt?.type === "text";
                        if (allowEmpty || promptInput.trim()) {
                          void handleSubmitPrompt(promptInput);
                        }
                      }
                    }}
                    placeholder={session.prompt.placeholder || "粘贴授权码或回调链接..."}
                  />
                )}
              </div>
              <Button
                size="sm"
                variant="default"
                disabled={submitting || (session.prompt.type !== "text" && !promptInput.trim())}
                onClick={() => void handleSubmitPrompt(promptInput)}
              >
                {submitting ? "提交中..." : session.prompt.type === "text" ? "继续" : "提交"}
              </Button>
            </div>
          )}
        </div>
      )}

      {session?.status === "failed" && session.error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          登录未完成：{session.error}。可检查代理或重新点击登录；已有凭据与模型配置未受影响。
        </div>
      )}
    </div>
  );
}
