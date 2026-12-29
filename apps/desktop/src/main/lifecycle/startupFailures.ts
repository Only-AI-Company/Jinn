import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppNotice } from "@shared/ipc";
import { redactLikelySecrets } from "../storage/redaction";

/** A step of starting up that the app can open without, at a cost the person should know about. */
export type StartupStep =
  | "model-runtime"
  | "stale-approvals"
  | "open-proposals"
  | "browser-recovery"
  | "browser-bridge"
  | "stale-partner-jobs"
  | "interrupted-threads"
  | "interrupted-autonomous-tasks"
  | "extensions";

/** What a step that did not finish costs, what to do about it, and what it did not touch. */
const STEP_TEXT: Readonly<Record<StartupStep, { readonly title: string; readonly what: string; readonly do: string; readonly safe: string }>> = {
  "model-runtime": {
    title: "模型这次没有准备好",
    what: "应用启动时没能载入模型，模型列表可能是空的，或者发出去的消息没有回应。",
    do: "到「设置 → 模型服务」里重新选一次模型；还不行就重启应用。",
    safe: "对话记录和保存过的模型设置都还在。",
  },
  "stale-approvals": {
    title: "上次留下的确认卡片可能还在",
    what: "应用启动时没能把上次没处理的确认卡片作废。",
    do: "看到旧的确认卡片时不用点它；重新发起那一步会出一张新的卡片。",
    safe: "没有任何操作被执行。",
  },
  "open-proposals": {
    title: "等你决定的那几步可能没对上",
    what: "应用启动时没能核对上次留下的、等你决定的操作：有的可能显示的状态不对。",
    do: "重启应用会再核对一次；批准之前先看一眼卡片上写的内容和状态。",
    safe: "没有任何操作被发出；每一步仍然要你批准才会执行。",
  },
  "browser-recovery": {
    title: "内置浏览器的状态这次没有整理好",
    what: "应用启动时没能整理内置浏览器：下载文件的清理和当前使用的身份。",
    do: "重启应用会再整理一次；现在要用哪个身份，在「设置 → 浏览器身份」里选。",
    safe: "浏览器身份和网页的登录状态都还在。",
  },
  "browser-bridge": {
    title: "助手这次操作不了网页",
    what: "内置浏览器没有启动成功，助手调用浏览器会失败。",
    do: "重启应用会再试一次。",
    safe: "浏览器身份和网页的登录状态都还在。",
  },
  "stale-partner-jobs": {
    title: "伙伴任务的状态可能没对上",
    what: "应用启动时没能核对上次没跑完的伙伴任务，它们可能还显示为进行中。",
    do: "重启应用会再核对一次；确实没在跑的任务可以直接取消。",
    safe: "任务留下的文件和记录都还在。",
  },
  "interrupted-threads": {
    title: "有些对话可能还显示为进行中",
    what: "应用启动时没能把上次退出时正在进行的对话标回空闲，它们实际没有在跑。",
    do: "重启应用会再核对一次。",
    safe: "对话内容都还在，什么都没有继续执行。",
  },
  "interrupted-autonomous-tasks": {
    title: "自主任务未完成启动核对",
    what: "上次的自主执行记录没有成功核对，可能仍显示为执行中。",
    do: "重启应用后再开启自主执行；先检查已有进度和外部操作结果。",
    safe: "不会自动重放上次的操作。",
  },
  "extensions": {
    title: "插件这次没有加载",
    what: "应用启动时没能载入插件，它们提供的工具暂时用不了。",
    do: "到「设置 → 插件」里重新载入，或重启应用。",
    safe: "插件本身和它们的设置都没有被改动。",
  },
};

const UNREADABLE_ERROR = "（这段错误内容读不出来）";

/** A text for a card or a box, cut where nobody would read further. Until 2026-12-14 a reason of any length was shown whole. */
const clamp = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}…（后面的内容省略）`);

/**
 * What an error says, read where an error is already being handled — so reading it must not throw.
 * An error can have no text form, or a stack that will not read. Until 2026-12-14 quoting such an
 * error threw a second one: out of a step the app could have opened without, and before the exit
 * of a start that could not go on. It is said that it could not be read, and the rest is still said.
 */
function readError(error: unknown): { readonly message: string; readonly stack: string } {
  try {
    if (!(error instanceof Error)) return { message: String(error), stack: "" };
    return { message: String(error.message), stack: typeof error.stack === "string" ? error.stack : "" };
  } catch {
    return { message: UNREADABLE_ERROR, stack: "" };
  }
}

const reasonOf = (error: unknown): string => redactLikelySecrets(readError(error).message);

/** An error for the standard error — a terminal keeps what it is shown — with secrets out, frames included. */
function errorForLog(error: unknown): string {
  const { message, stack } = readError(error);
  // Read as one text: a frame can carry a path with a key in it as much as the message can.
  // The frames alone are kept of the stack: the lines before them say the message again.
  const frames = stack.split("\n").filter((line) => /^\s+at\s/.test(line));
  return redactLikelySecrets(frames.length > 0 ? `${message}\n${frames.join("\n")}` : message);
}

/**
 * What could not be done as the app started. The app opens anyway, without what the step provides,
 * and the person is told in a card — once per step — instead of finding out from something missing.
 * Until 2026-12-13 each of these steps was dropped without a word when it failed.
 */
export class StartupFailures {
  private readonly failed = new Map<StartupStep, string>();

  /** Runs one startup step: one that cannot finish costs what it provides, never the start itself. */
  async run<T>(step: StartupStep, work: Promise<T>, withoutIt: T): Promise<T> {
    try {
      return await work;
    } catch (error) {
      // Said once for a step however many ways it failed; the first reason is the one kept. Every
      // failure is on the standard error with its stack; the card keeps the error's own message.
      console.error(`[Jinn Boot] step "${step}" did not finish: ${errorForLog(error)}`);
      if (!this.failed.has(step)) this.failed.set(step, clamp(reasonOf(error), 300));
      return withoutIt;
    }
  }

  notices(): readonly Omit<AppNotice, "id">[] {
    return [...this.failed].map(([step, reason]) => {
      const text = STEP_TEXT[step];
      return {
        title: text.title,
        body: `${text.what}\n该做什么：${text.do}\n什么还是好的：${text.safe}\n原因：${reason}`,
        action: null,
        actionLabel: null,
      };
    });
  }
}

/** Where the one startup error is kept, in the directory that is this app's own whatever else failed. */
export function fatalStartupLogPath(userDataDir: string): string {
  return join(userDataDir, "startup-error.log");
}

/**
 * The app could not start: said where the person will see it, and kept where it can be read once the
 * box is gone. Until 2026-12-13 it was a line on the standard error, which nobody sees who opens the
 * app from the Dock — not even the database's own message saying where its pre-upgrade copy is.
 * Returns the exit code.
 */
export function reportFatalStartup(
  error: unknown,
  deps: {
    readonly logFile: string;
    readonly appVersion: string;
    readonly show: (title: string, body: string) => void;
  },
): number {
  const { message, stack } = readError(error);
  const detail = redactLikelySecrets(stack === "" ? message : `${message}\n${stack}`);
  let kept = true;
  try {
    mkdirSync(dirname(deps.logFile), { recursive: true });
    // Paths, and whatever the error said: for the person and whoever helps them, not every account.
    writeFileSync(deps.logFile, `Jinn ${deps.appVersion} 没能启动\n${new Date().toISOString()}\n\n${detail}\n`, { mode: 0o600 });
  } catch (error) {
    // The person is told below that nothing was kept; whoever reads the terminal is told why (until 2026-12-14 they were not).
    console.error(`[Jinn Boot] the startup error could not be kept in a file: ${errorForLog(error)}`);
    kept = false;
  }
  // With no record kept, the box is the only place the whole reason is: all of it is shown there,
  // and a message that says nothing is said to be unreadable (until 2026-12-14 only its first
  // line was shown, and a blank one left `原因：` with nothing after it).
  const shown = kept ? (detail.split("\n")[0] ?? "") : clamp(detail, 4_000);
  try {
    deps.show(
      "Jinn 没能启动",
      [
        "发生了什么：Jinn 在启动时遇到错误，没能打开。",
        kept
          ? `该做什么：重新打开一次。还是不行的话，把这份记录发给帮你维护的人：\n${deps.logFile}`
          : "该做什么：重新打开一次。还是不行的话，把下面的原因发给帮你维护的人。",
        "什么还是好的：对话、设置和记忆都还在原来的位置，没有因为这次失败被删除。",
        `原因：${shown.trim() || UNREADABLE_ERROR}`,
      ].join("\n\n"),
    );
  } catch (error) {
    console.error(`[Jinn Boot] the error box could not be shown: ${errorForLog(error)}`);
  }
  return 1;
}

/**
 * What the real app does when starting up cannot go on: the error on the standard error as before,
 * then said in a native box (there may be no window to say it in) and kept in a file, then out.
 * The box is for someone at the screen: a start nobody is watching — an acceptance run — is told
 * by `JINN_STARTUP_ERROR_BOX=0` to keep the record and leave, since nothing there dismisses a box.
 */
export function exitOnFatalStartup(
  error: unknown,
  deps: {
    readonly app: { getPath(name: "userData"): string; getVersion(): string; exit(code: number): void };
    readonly showErrorBox: (title: string, body: string) => void;
  },
): void {
  console.error(`[Jinn Boot] fatal startup error: ${errorForLog(error)}`);
  const app = deps.app;
  try {
    app.exit(
      reportFatalStartup(error, {
        logFile: fatalStartupLogPath(app.getPath("userData")),
        appVersion: app.getVersion(),
        show: process.env.JINN_STARTUP_ERROR_BOX === "0" ? () => undefined : deps.showErrorBox,
      }),
    );
  } catch (reportError) {
    // Not even the app's own directory could be named, so nothing can be kept. The app still leaves:
    // with no window and no exit it would sit in the Dock as if it were running (until 2026-12-13 it did).
    console.error(`[Jinn Boot] the startup error could not be fully reported: ${errorForLog(reportError)}`);
    app.exit(1);
  }
}

/** What a start that cannot go on needs of the app: where its own directory is, its version, how it leaves, how it says so in a box. */
export type FatalStartupDeps = Parameters<typeof exitOnFatalStartup>[1];

/**
 * A step that runs while the app's main module is still loading — before there is a window, and
 * before the catch on "ready" exists to receive a failure. One that throws is shown and kept like
 * any other start that cannot go on, and the app leaves. Until 2026-12-14 it was thrown where
 * nothing caught it: the app stayed in the Dock with no window, and kept no record.
 */
export function startOrExit<T>(step: () => T, deps: FatalStartupDeps): T | undefined {
  try {
    return step();
  } catch (error) {
    exitOnFatalStartup(error, deps);
    return undefined;
  }
}

/**
 * What nothing else catches while the app's main module is loading: a module that throws while it
 * is read throws before the first line of the main module runs, so no `try` there can hold it.
 * Until 2026-12-14 such a throw had nothing to receive it: Electron said it in a box of its own,
 * kept no record, and left the app in the Dock with no window. Returns what lets go, for once the
 * module has loaded and every later failure is caught where it happens.
 */
export function catchWhatEscapes(report: (error: unknown) => void): () => void {
  process.on("uncaughtException", report);
  return () => {
    process.off("uncaughtException", report);
  };
}
