import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import type {
  ProviderOAuthPromptView,
  ProviderOAuthSessionState,
} from "@shared/providers";
import type { ProviderManager } from "./providerManager";

interface PendingPrompt {
  readonly promptId: string;
  readonly resolve: (value: string) => void;
  readonly reject: (reason: Error) => void;
  readonly cleanup: () => void;
}

interface ActiveOAuthSession {
  readonly sessionId: string;
  readonly providerId: string;
  readonly abortController: AbortController;
  pendingPrompt: PendingPrompt | null;
  state: ProviderOAuthSessionState;
}

export interface ProviderOAuthServiceDeps {
  readonly providerManager: Pick<
    ProviderManager,
    "ensureRuntime" | "getVaultStatus" | "logoutProvider" | "onSubscriptionLogin"
  >;
  readonly userDataDir: string;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly agentName?: string;
  readonly onAuthChanged?: (providerId: string) => void;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isSafeExternalOAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return true;
    return false;
  } catch {
    return false;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function toPromptView(promptId: string, prompt: AuthPrompt): ProviderOAuthPromptView {
  if (prompt.type === "select") {
    return {
      promptId,
      type: "select",
      message: prompt.message,
      options: prompt.options.map((opt) => ({
        id: opt.id,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      })),
    };
  }
  return {
    promptId,
    type: prompt.type,
    message: prompt.message,
    ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
  };
}

/**
 * Coordinates interactive Pi 1.8.0 native OAuth subscription login flows between the main process
 * (`ModelRuntime.login` / `logout`) and the renderer settings UI.
 *
 * Handles browser callback + `manual_code` race cancellation (`prompt.signal`), device-code flows,
 * interactive select/text prompts, clean cancellation, and persistent installation `deviceId`.
 */
export class ProviderOAuthService {
  private readonly sessions = new Map<string, ActiveOAuthSession>();
  private readonly listeners = new Set<(state: ProviderOAuthSessionState) => void>();
  private readonly deviceIdPath: string;
  private cachedDeviceId: string | null = null;

  constructor(private readonly deps: ProviderOAuthServiceDeps) {
    this.deviceIdPath = join(deps.userDataDir, "jinn", "oauth-device-id");
  }

  onStateChanged(listener: (state: ProviderOAuthSessionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(providerId: string): ProviderOAuthSessionState | null {
    return this.sessions.get(providerId)?.state ?? null;
  }

  async openUrl(rawUrl: string): Promise<void> {
    if (!isSafeExternalOAuthUrl(rawUrl)) {
      throw new Error("只能打开 HTTPS 或本机回环的授权链接，已阻止不安全的地址。");
    }
    await this.deps.openExternalUrl(rawUrl);
  }

  async startLogin(providerId: string): Promise<ProviderOAuthSessionState> {
    const vault = this.deps.providerManager.getVaultStatus();
    if (vault.status !== "ready") {
      throw new Error(
        "本机密钥库尚未解锁，无法保存订阅凭据。请先点击「系统授权解锁」，再发起 OAuth 订阅登录。",
      );
    }

    const runtime = await this.deps.providerManager.ensureRuntime();
    const provider = runtime.getProvider(providerId);
    if (!provider) {
      throw new Error(`未找到服务商「${providerId}」，请刷新列表后重试。`);
    }
    if (!provider.auth?.oauth) {
      throw new Error(`服务商「${provider.name}」不支持 OAuth 订阅登录。`);
    }

    const existing = this.sessions.get(providerId);
    if (existing && existing.state.status === "running") {
      this.abortSession(existing, "cancelled", null, "已重新发起登录，上次会话已取消。");
    }

    const sessionId = randomUUID();
    const abortController = new AbortController();
    const session: ActiveOAuthSession = {
      sessionId,
      providerId,
      abortController,
      pendingPrompt: null,
      state: {
        sessionId,
        providerId,
        status: "running",
        progressMessage: `正在启动 ${provider.auth.oauth.name} 登录流程...`,
        info: null,
        authUrl: null,
        deviceCode: null,
        prompt: null,
        error: null,
        updatedAt: nowIso(),
      },
    };
    this.sessions.set(providerId, session);
    this.emit(session.state);

    const interaction: AuthInteraction = {
      signal: abortController.signal,
      notify: (event) => this.handleNotify(session, event),
      prompt: (prompt) => this.handlePrompt(session, prompt),
    };

    void runtime
      .login(providerId, "oauth", interaction, {
        getDeviceId: () => this.getOrCreateDeviceId(),
        agentName: this.deps.agentName ?? "Jinn",
      })
      .then(async () => {
        if (this.sessions.get(providerId) !== session) return;
        this.clearPendingPrompt(session);
        await runtime.refresh({ providers: [providerId], allowNetwork: false }).catch(() => undefined);
        // Login done means the service's models are ready: its built-in list restored and all of
        // it switched on, so nothing is left to do by hand before the first message can be sent.
        await this.deps.providerManager.onSubscriptionLogin(providerId);
        this.updateSession(session, {
          status: "succeeded",
          progressMessage: "订阅登录成功，凭据已加密保存至本机钥匙串。",
          authUrl: null,
          deviceCode: null,
          prompt: null,
          error: null,
        });
        this.deps.onAuthChanged?.(providerId);
      })
      .catch((error: unknown) => {
        if (this.sessions.get(providerId) !== session) return;
        this.clearPendingPrompt(session);
        if (abortController.signal.aborted) {
          if (session.state.status === "running") {
            this.updateSession(session, {
              status: "cancelled",
              progressMessage: "已取消登录。",
              prompt: null,
              error: null,
            });
          }
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.updateSession(session, {
          status: "failed",
          progressMessage: null,
          prompt: null,
          error: message || "订阅登录失败，请检查网络或代理后重试；原有配置未受影响。",
        });
      });

    return session.state;
  }

  submitPrompt(sessionId: string, promptId: string, value: string): void {
    const session = Array.from(this.sessions.values()).find((item) => item.sessionId === sessionId);
    if (!session || session.state.status !== "running") {
      throw new Error("当前登录会话已结束或不存在，请重新发起订阅登录。");
    }
    const pending = session.pendingPrompt;
    if (!pending || pending.promptId !== promptId) {
      throw new Error("该步骤已自动完成或过期，无需重复提交。");
    }
    session.pendingPrompt = null;
    pending.cleanup();
    this.updateSession(session, {
      prompt: null,
      progressMessage: "已提交，正在完成验证...",
    });
    pending.resolve(value);
  }

  cancelLogin(providerId: string): void {
    const session = this.sessions.get(providerId);
    if (!session || session.state.status !== "running") return;
    this.abortSession(session, "cancelled", null, "已取消登录。");
  }

  async logout(providerId: string): Promise<void> {
    this.cancelLogin(providerId);
    await this.deps.providerManager.logoutProvider(providerId);
    const idleState: ProviderOAuthSessionState = {
      sessionId: null,
      providerId,
      status: "idle",
      progressMessage: null,
      info: null,
      authUrl: null,
      deviceCode: null,
      prompt: null,
      error: null,
      updatedAt: nowIso(),
    };
    this.sessions.delete(providerId);
    this.emit(idleState);
    this.deps.onAuthChanged?.(providerId);
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.state.status === "running") {
        this.abortSession(session, "cancelled", null, "应用正在退出，登录已中止。");
      }
    }
    this.sessions.clear();
  }

  private handleNotify(session: ActiveOAuthSession, event: AuthEvent): void {
    if (this.sessions.get(session.providerId) !== session || session.state.status !== "running") return;
    switch (event.type) {
      case "auth_url": {
        this.updateSession(session, {
          authUrl: {
            url: event.url,
            ...(event.instructions ? { instructions: event.instructions } : {}),
          },
          deviceCode: null,
          progressMessage: "请在浏览器中完成授权；授权完成后会自动返回 Jinn。",
        });
        if (isSafeExternalOAuthUrl(event.url)) {
          void this.deps.openExternalUrl(event.url).catch(() => undefined);
        }
        break;
      }
      case "device_code": {
        this.updateSession(session, {
          deviceCode: {
            userCode: event.userCode,
            verificationUri: event.verificationUri,
            ...(event.expiresInSeconds !== undefined ? { expiresInSeconds: event.expiresInSeconds } : {}),
          },
          authUrl: null,
          progressMessage: "请复制下方授权码并在浏览器验证页输入，系统会自动检测登录结果。",
        });
        break;
      }
      case "progress": {
        this.updateSession(session, { progressMessage: event.message });
        break;
      }
      case "info": {
        this.updateSession(session, {
          info: {
            message: event.message,
            ...(event.links ? { links: event.links } : {}),
          },
        });
        break;
      }
    }
  }

  private handlePrompt(session: ActiveOAuthSession, prompt: AuthPrompt): Promise<string> {
    if (session.abortController.signal.aborted) {
      return Promise.reject(new Error("登录已取消"));
    }
    if (prompt.signal?.aborted) {
      return Promise.reject(new Error("Prompt aborted"));
    }

    this.clearPendingPrompt(session);
    const promptId = randomUUID();
    const view = toPromptView(promptId, prompt);

    return new Promise<string>((resolve, reject) => {
      const onSessionAbort = (): void => {
        if (session.pendingPrompt?.promptId !== promptId) return;
        session.pendingPrompt = null;
        cleanup();
        reject(new Error("登录已取消"));
      };

      const onPromptAbort = (): void => {
        if (session.pendingPrompt?.promptId !== promptId) return;
        session.pendingPrompt = null;
        cleanup();
        if (this.sessions.get(session.providerId) === session && session.state.status === "running") {
          this.updateSession(session, { prompt: null });
        }
        reject(new Error("Prompt aborted"));
      };

      const cleanup = (): void => {
        session.abortController.signal.removeEventListener("abort", onSessionAbort);
        prompt.signal?.removeEventListener("abort", onPromptAbort);
      };

      session.abortController.signal.addEventListener("abort", onSessionAbort, { once: true });
      prompt.signal?.addEventListener("abort", onPromptAbort, { once: true });
      session.pendingPrompt = { promptId, resolve, reject, cleanup };
      this.updateSession(session, { prompt: view });
    });
  }

  private abortSession(
    session: ActiveOAuthSession,
    status: "cancelled" | "failed",
    error: string | null,
    progressMessage: string | null,
  ): void {
    const pending = session.pendingPrompt;
    session.pendingPrompt = null;
    pending?.cleanup();
    if (!session.abortController.signal.aborted) {
      session.abortController.abort();
    }
    pending?.reject(new Error(error ?? "登录已取消"));
    this.updateSession(session, {
      status,
      progressMessage,
      prompt: null,
      error,
    });
  }

  private clearPendingPrompt(session: ActiveOAuthSession): void {
    const pending = session.pendingPrompt;
    if (!pending) return;
    session.pendingPrompt = null;
    pending.cleanup();
  }

  private updateSession(session: ActiveOAuthSession, patch: Partial<ProviderOAuthSessionState>): void {
    session.state = {
      ...session.state,
      ...patch,
      updatedAt: nowIso(),
    };
    this.emit(session.state);
  }

  private emit(state: ProviderOAuthSessionState): void {
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // Isolate bad listeners so login state progression is never disrupted.
      }
    }
  }

  private getOrCreateDeviceId(): string {
    if (this.cachedDeviceId) return this.cachedDeviceId;
    try {
      if (existsSync(this.deviceIdPath)) {
        const existing = readFileSync(this.deviceIdPath, "utf8").trim();
        if (existing && existing.length <= 128) {
          this.cachedDeviceId = existing;
          return existing;
        }
      }
    } catch {
      // Fall through and create a fresh device id.
    }
    const created = randomUUID();
    this.cachedDeviceId = created;
    try {
      mkdirSync(dirname(this.deviceIdPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.deviceIdPath, `${created}\n`, { encoding: "utf8", mode: 0o600 });
      chmodSync(this.deviceIdPath, 0o600);
    } catch {
      // Keep the in-memory id for this session even if persistence fails.
    }
    return created;
  }
}
