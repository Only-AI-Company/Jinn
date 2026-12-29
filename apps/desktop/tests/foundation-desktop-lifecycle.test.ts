import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  createNotifier,
  installActivation,
  installPowerWatch,
  syncLoginItem,
} from "../src/main/lifecycle/desktopIntegration";
import { computeNextCronTime } from "../src/main/scheduler/rhythmScheduler";

/** An Electron object with just what these functions touch; each records what it was asked. */
function fakeElectron(): { app: EventEmitter & { setLoginItemSettings: ReturnType<typeof vi.fn>; isPackaged: boolean; getLoginItemSettings: ReturnType<typeof vi.fn> }; powerMonitor: EventEmitter; Notification: unknown; shown: { title: string; click: () => void }[] } {
  const shown: { title: string; click: () => void }[] = [];
  let openAtLogin = false;
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: true,
      getLoginItemSettings: vi.fn(() => ({ openAtLogin })),
      setLoginItemSettings: vi.fn((settings: { openAtLogin: boolean }) => { openAtLogin = settings.openAtLogin; }),
    }),
    powerMonitor: new EventEmitter(),
    Notification: class {
      static isSupported(): boolean {
        return true;
      }
      constructor(private readonly options: { title: string }) {}
      on(_event: "click", listener: () => void): void {
        shown.push({ title: this.options.title, click: listener });
      }
      show(): void {
        /* recorded on construction of the click handler */
      }
    },
    shown,
  };
}

describe("Desktop lifecycle: Dock reopen, wake, login item, notifications", () => {
  it("reopens the main window on Dock click while other windows outlive it, and brings an existing one forward", () => {
    const electron = fakeElectron();
    interface FakeWindow { isDestroyed(): boolean; isMinimized(): boolean; show(): void; focus(): void; restore(): void }
    const makeWindow = (): FakeWindow => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
      restore: vi.fn(),
    });
    let main: FakeWindow | null = null;
    const attach = vi.fn();
    installActivation(electron.app as never, {
      mainWindow: () => main as never,
      createMainWindow: () => {
        main = makeWindow();
        return main as never;
      },
      attach: (window) => attach(window),
    });

    // The main window was closed; a hidden browser window is still open (which used to block the Dock click).
    main = null;
    electron.app.emit("activate");
    expect(attach).toHaveBeenCalledTimes(1);

    // Already open: brought forward, not made twice.
    electron.app.emit("activate");
    expect(attach).toHaveBeenCalledTimes(1);
    expect(vi.mocked(main!.show)).toHaveBeenCalled();
    expect(vi.mocked(main!.focus)).toHaveBeenCalled();
  });

  it("runs the schedule check on resume and on unlock", () => {
    const electron = fakeElectron();
    const onWake = vi.fn();
    installPowerWatch(electron.powerMonitor as never, onWake);
    electron.powerMonitor.emit("resume");
    electron.powerMonitor.emit("unlock");
    expect(onWake).toHaveBeenCalledTimes(2);
  });

  it("keeps the system's login item equal to the setting", () => {
    const electron = fakeElectron();
    syncLoginItem(electron.app as never, false);
    syncLoginItem(electron.app as never, true);
    syncLoginItem(electron.app as never, true);
    syncLoginItem(electron.app as never, false);
    expect(electron.app.setLoginItemSettings.mock.calls).toEqual([[{ openAtLogin: true }], [{ openAtLogin: false }]]);
  });

  it("never registers the development host as a login item", () => {
    const electron = fakeElectron();
    electron.app.isPackaged = false;
    syncLoginItem(electron.app as never, true);
    syncLoginItem(electron.app as never, false);
    expect(electron.app.setLoginItemSettings).not.toHaveBeenCalled();
  });

  it("shows a system notification only when the app is not in front; a click brings the window forward", () => {
    const electron = fakeElectron();
    let focused = true;
    let shownCount = 0;
    const host = { mainWindow: () => ({ isDestroyed: () => false, isVisible: () => true, isFocused: () => focused, show: () => void (shownCount += 1), focus: () => undefined, isMinimized: () => false }) as never };
    const notify = createNotifier({ Notification: electron.Notification as never }, host);

    notify({ title: "有一件事等你确认", body: "发邮件给 Alice" });
    expect(electron.shown).toHaveLength(0);

    focused = false;
    notify({ title: "有一件事等你确认", body: "发邮件给 Alice" });
    expect(electron.shown.map((n) => n.title)).toEqual(["有一件事等你确认"]);
    electron.shown[0]!.click();
    expect(shownCount).toBe(1);
  });

  it("computes the next slot from the moment of waking, so a missed one does not chain", () => {
    const now = new Date("2026-12-09T10:07:00.000Z");
    expect(computeNextCronTime("0 * * * *", now)?.toISOString()).toBe("2026-12-09T11:00:00.000Z");
  });
});

describe("What the person is told out of the app", () => {
  it("a finished rhythm is news, and one stopped by hand is not", async () => {
    const { rhythmSettledNotice } = await import("../src/main/lifecycle/desktopIntegration");
    expect(rhythmSettledNotice({ title: "日报" }, { status: "completed" })).toMatchObject({ title: "定时任务已完成" });
    expect(rhythmSettledNotice({ title: "日报" }, { status: "timeout" })?.body).toContain("超时结束");
    expect(rhythmSettledNotice({ title: "日报" }, { status: "failed" })?.title).toBe("定时任务需要你看一下");
    expect(rhythmSettledNotice({ title: "日报" }, { status: "cancelled" })).toBeNull();
    // A run that parked a step reached its end; the step is told about on its own.
    expect(rhythmSettledNotice({ title: "日报" }, { status: "needs_user" })).toBeNull();
  });

  it("a notice about a conversation names it, and says what the run said; a rhythm that switched itself off is told", async () => {
    const { rhythmSchedulerEvents } = await import("../src/main/lifecycle/desktopIntegration");
    const notices: Array<{ title: string; body: string; threadId?: string }> = [];
    const paused: string[] = [];
    const events = rhythmSchedulerEvents(
      (notice) => notices.push(notice),
      undefined,
      (_rhythm, message) => paused.push(message),
    );
    events.onRunSettled({ title: "日报" }, { status: "completed", threadId: "thr-1", summary: "三个客户都跟完了" });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.threadId).toBe("thr-1");
    expect(notices[0]?.body).toContain("三个客户都跟完了");
    // Until 2026-12-26 only a source's plan was told of; a conversational rhythm went on failing
    // silently until the person noticed it had stopped.
    events.onCircuitTripped({ title: "日报" }, "连续失败 3 次");
    expect(paused).toEqual(["连续失败 3 次"]);
  });

  it("interrupted rhythms notice stays single-line concise with a direct goals jump action", async () => {
    const { interruptedRhythmsNotice } = await import("../src/main/lifecycle/desktopIntegration");
    const { INTERRUPTED_RUN_FALLBACK_SUMMARY, interruptedRunsNotice } = await import("../src/main/lifecycle/startupRecovery");
    expect(interruptedRhythmsNotice(1)).toEqual({
      title: "有 1 条定时任务上次没有跑完",
      body: "",
      action: "open-goals",
      actionLabel: "查看",
    });
    expect(
      interruptedRunsNotice(1, [{ runId: "r1", threadId: "t1", lastStepSummary: INTERRUPTED_RUN_FALLBACK_SUMMARY }]),
    ).toMatchObject({
      title: "有 1 次运行上次异常中断",
      body: "",
      action: "continue-thread",
      actionLabel: "继续执行",
    });
    expect(
      interruptedRunsNotice(1, [{ runId: "r2", threadId: "t2", lastStepSummary: "调用 gmail_search" }]),
    ).toMatchObject({
      title: "有 1 次运行上次异常中断",
      body: "停在：调用 gmail_search",
    });
  });
});

describe("Secrets in what is shown or reported", () => {
  it("masks a key by its shape and by the name it is under, and leaves counts alone", async () => {
    const { redactLikelySecrets } = await import("../src/main/storage/redaction");
    expect(redactLikelySecrets("Authorization: Bearer abc123")).toMatch(/^Authorization: \[REDACTED:HEADER_[a-z2-7]{8}\]$/);
    expect(redactLikelySecrets("Authorization: Bearer abc123")).not.toContain("abc123");
    expect(redactLikelySecrets('"apiKey":"sk-live-abcdefgh1234567890"')).not.toContain("sk-live-abcdefgh1234567890");
    expect(redactLikelySecrets("password=hunter22")).toMatch(/^password=\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(redactLikelySecrets("sk-abcdefghijklmnopqrstuvwxyz")).toMatch(/^\[REDACTED:TOKEN_[a-z2-7]{8}\]$/);
    expect(redactLikelySecrets("Authorization=Bearer eyJhbGciOi.eyJzdWIi.sgnature")).not.toContain("eyJhbGciOi");
    // Numbers and ordinary words under those names are not secrets.
    expect(redactLikelySecrets("token: 500")).toBe("token: 500");
    expect(redactLikelySecrets("max_tokens=4096")).toBe("max_tokens=4096");
  });

  it("knows a key under a Chinese name, and does not take an ordinary adjective for a scheme", async () => {
    const { redactLikelySecrets } = await import("../src/main/storage/redaction");
    // The person's own language is where a key is most often pasted. Until 2026-12-13 only English
    // names were read, and a password under `密码` went into previews and logs as it was.
    expect(redactLikelySecrets("密码：abc123")).toMatch(/^密码：\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(redactLikelySecrets('"口令": "hunter22"')).toMatch(/^"口令": "\[REDACTED:VALUE_[a-z2-7]{8}\]"$/);
    expect(redactLikelySecrets("密钥=sk-live-abcdefgh1234567890")).not.toContain("abcdefgh1234567890");
    expect(redactLikelySecrets("授权码：abcd1234")).toMatch(/^授权码：\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(redactLikelySecrets("令牌: zzzz1234")).not.toContain("zzzz1234");
    // `Basic` is a scheme only after `Authorization`; on its own it is a word (until 2026-12-13
    // "Basic settings" came back as "Basic [REDACTED]").
    expect(redactLikelySecrets("Basic settings")).toBe("Basic settings");
    expect(redactLikelySecrets("Basic authentication is off")).toBe("Basic authentication is off");
    expect(redactLikelySecrets("-H 'Authorization: Basic dXNlcjpwYXNz'")).not.toContain("dXNlcjpwYXNz");
    expect(redactLikelySecrets("basic_auth: dXNlcjpwYXNz")).not.toContain("dXNlcjpwYXNz");
  });

  it("keeps in a password and a key in the shapes a command is written in, and leaves a name and a reason readable", async () => {
    const { redactLikelySecrets } = await import("../src/main/storage/redaction");
    // Each of these went into a notification and its record as it was, until 2026-12-14.
    const leaks: readonly [string, string][] = [
      ["curl -u admin:hunter22 https://api.example.com/v1/x", "hunter22"],
      ["curl --user 'admin:hunter22' https://api.example.com/v1/x", "hunter22"],
      ["git clone https://alice:hunter22@example.com/repo.git", "hunter22"],
      ["mysql://root:toor@db.internal:3306/x", "toor"],
      ["https://maps.googleapis.com/x?key=abc123def456", "abc123def456"],
      ["https://x.example/s?sas=abc123def456&sig=abc123def456", "abc123def456"],
      ["https://x.example/callback?code=abc123def456", "abc123def456"],
      ["Authorization: bearer abc123def456", "abc123def456"],
      ["Authorization: Token abc123def456", "abc123def456"],
      [`-H 'Authorization: Digest username="admin", response="abc123def456"'`, "abc123def456"],
      [`Authorization:Digest username="admin", response="abc123def456", nonce="n"`, "abc123def456"],
      ["X-Auth: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["auth: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
      ["sessionid=abc123def456", "abc123def456"],
      ["signing_key=abc123def456", "abc123def456"],
      ["encryption-key=abc123def456", "abc123def456"],
      ["secretAccessKey=abc123def456", "abc123def456"],
      ["sshpass -p hunter22 ssh u@example.com", "hunter22"],
      ["mysql -u root -phunter22 -h db.internal", "hunter22"],
      ["machine api.example.com login alice password hunter22", "hunter22"],
      ["密码 hunter22", "hunter22"],
      ["-H 'Cookie: session=abc123def456'", "abc123def456"],
      ["curl -b 'sessionid=abc123def456' https://x.example/", "abc123def456"],
      ["credentials=abc123def456", "abc123def456"],
      ["api key: abc123def456", "abc123def456"],
      ["sk_live_abcdefghijklmnop", "sk_live_abcdefghijklmnop"],
      ["https://hooks.slack.com/services/T00000000/B00000000/abcdefghijklmnopqrst", "abcdefghijklmnopqrst"],
    ];
    for (const [text, secret] of leaks) expect(redactLikelySecrets(text), text).not.toContain(secret);

    // A reference to the vault is a name, and says which entry is missing.
    expect(redactLikelySecrets("OPENAI_API_KEY=keychain:openai_api_key")).toBe("OPENAI_API_KEY=keychain:openai_api_key");
    expect(redactLikelySecrets("Authorization: keychain:tavily_key")).toBe("Authorization: keychain:tavily_key");
    // A reason is not a secret, and neither is a setting or a count.
    expect(redactLikelySecrets("token: expired")).toBe("token: expired");
    expect(redactLikelySecrets("cat: /etc/passwd: Permission denied")).toBe("cat: /etc/passwd: Permission denied");
    expect(redactLikelySecrets("password: must be at least 8 characters")).toBe("password: must be at least 8 characters");
    expect(redactLikelySecrets('{"has_secret": true}')).toBe('{"has_secret": true}');
    expect(redactLikelySecrets("TOKEN=auto")).toBe("TOKEN=auto");
    expect(redactLikelySecrets("token: 5000")).toBe("token: 5000");
    expect(redactLikelySecrets("ssh git@github.com")).toBe("ssh git@github.com");
    expect(redactLikelySecrets("curl --cookie-jar /tmp/jars https://x.example/")).toBe("curl --cookie-jar /tmp/jars https://x.example/");
    expect(redactLikelySecrets('{"Authorization": "keychain:tavily_key"}')).toBe('{"Authorization": "keychain:tavily_key"}');
    expect(redactLikelySecrets("bearer bonds are registered")).toBe("bearer bonds are registered");
    expect(redactLikelySecrets("mysql -u root -p mydb")).toBe("mysql -u root -p mydb");
    // A number alone under a password is a PIN.
    expect(redactLikelySecrets("支付密码：483920")).toMatch(/^支付密码：\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    // Where a request goes stays readable when what carries it is masked.
    expect(redactLikelySecrets("-H 'Authorization: Bearer abc123def456' https://api.example.com/v1/x")).toMatch(
      /^-H 'Authorization: \[REDACTED:HEADER_[a-z2-7]{8}\]' https:\/\/api\.example\.com\/v1\/x$/,
    );
  });

  it("hides the Dock at module load and creates an unmapped non-focusable window under JINN_E2E_SILENT=1", async () => {
    const prevSilent = process.env.JINN_E2E_SILENT;
    process.env.JINN_E2E_SILENT = "1";
    vi.resetModules();

    const hideDock = vi.fn();
    const setIcon = vi.fn();
    const appendSwitch = vi.fn();
    const once = vi.fn();
    const constructed: Array<Record<string, unknown>> = [];
    const show = vi.fn();
    const showInactive = vi.fn();
    const focus = vi.fn();

    vi.doMock("electron", () => ({
      app: {
        isPackaged: false,
        getAppPath: () => process.cwd(),
        commandLine: { appendSwitch },
        dock: { hide: hideDock, setIcon },
        once,
      },
      shell: { openExternal: vi.fn() },
      nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
      BrowserWindow: class {
        readonly webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn(), getURL: () => "" };
        constructor(opts: Record<string, unknown>) {
          constructed.push(opts);
        }
        on(): void {}
        loadURL(): Promise<void> {
          return Promise.resolve();
        }
        loadFile(): Promise<void> {
          return Promise.resolve();
        }
        show = show;
        showInactive = showInactive;
        focus = focus;
        isDestroyed(): boolean {
          return false;
        }
      },
    }));

    try {
      const { createMainWindowFactory, SILENT_E2E } = await import("../src/main/lifecycle/mainWindow");
      expect(SILENT_E2E).toBe(true);
      expect(hideDock).toHaveBeenCalledTimes(1);
      expect(appendSwitch).toHaveBeenCalledWith("disable-backgrounding-occluded-windows");

      const factory = createMainWindowFactory({ mainDir: "/tmp/main", rendererUrl: undefined });
      factory.ensure();

      expect(constructed).toHaveLength(1);
      expect(constructed[0]).toMatchObject({
        show: false,
        focusable: false,
        skipTaskbar: true,
        paintWhenInitiallyHidden: true,
      });
      expect(setIcon).not.toHaveBeenCalled();
      expect(show).not.toHaveBeenCalled();
      expect(showInactive).not.toHaveBeenCalled();
      expect(focus).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("electron");
      vi.resetModules();
      if (prevSilent === undefined) delete process.env.JINN_E2E_SILENT;
      else process.env.JINN_E2E_SILENT = prevSilent;
    }
  });
});
