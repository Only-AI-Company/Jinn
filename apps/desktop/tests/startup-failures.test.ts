import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exitOnFatalStartup,
  fatalStartupLogPath,
  reportFatalStartup,
  startOrExit,
  StartupFailures,
  type StartupStep,
} from "../src/main/lifecycle/startupFailures";
import { expectLog } from "./helpers/strictLogs";

/**
 * Starting up that does not go as planned. A step the app can open without costs what it provides
 * and is said in a card; a start that cannot go on is said in a box and kept in a file. Before
 * 2026-12-13 the first was dropped without a word and the second was a line nobody sees.
 */

const tempDirs: string[] = [];
const tempFiles: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-startup-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const file of tempFiles.splice(0)) rmSync(file, { force: true });
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const EVERY_STEP: readonly StartupStep[] = [
  "model-runtime",
  "stale-approvals",
  "browser-recovery",
  "browser-bridge",
  "stale-partner-jobs",
  "interrupted-threads",
  "extensions",
];

describe("A step of starting up that cannot finish", () => {
  it("costs what it provides and not the start, and is said once in a card that says what, what to do and what is safe", async () => {
    const failures = new StartupFailures();
    expect(failures.notices()).toEqual([]);
    // Each failure is on the standard error too, with its stack: the card keeps the first line only.
    expectLog('[Jinn Boot] step "extensions" did not finish');
    expectLog('[Jinn Boot] step "interrupted-threads" did not finish');

    // A step that finishes gives what it made, and says nothing.
    expect(await failures.run("extensions", Promise.resolve(["pi-ext-memory"]), [])).toEqual(["pi-ext-memory"]);
    expect(failures.notices()).toEqual([]);

    expect(await failures.run("extensions", Promise.reject(new Error("disk full")), [])).toEqual([]);
    expect(await failures.run("interrupted-threads", Promise.reject(new Error("database is locked")), undefined)).toBeUndefined();
    const [extensions, threads, ...rest] = failures.notices();
    expect(rest).toEqual([]);
    expect(extensions).toEqual({
      title: "插件这次没有加载",
      body: expect.stringContaining("它们提供的工具暂时用不了"),
      action: null,
      actionLabel: null,
    });
    for (const part of ["发生了什么|应用启动时", "该做什么：", "什么还是好的：", "原因：disk full"]) {
      expect(extensions?.body).toMatch(new RegExp(part));
    }
    expect(threads?.body).toContain("原因：database is locked");

    // The same step failing again is the same card: the first reason is the one kept.
    await failures.run("extensions", Promise.reject(new Error("later reason")), []);
    expect(failures.notices()).toHaveLength(2);
    expect(failures.notices()[0]?.body).toContain("原因：disk full");
  });

  it("has its three parts written for every step there is", async () => {
    const failures = new StartupFailures();
    expectLog('[Jinn Boot] step "');
    await Promise.all(EVERY_STEP.map((step) => failures.run(step, Promise.reject(new Error("x")), undefined)));
    const notices = [...failures.notices()];
    expect(notices.map((notice) => notice.title)).toEqual([
      "模型这次没有准备好",
      "上次留下的确认卡片可能还在",
      "内置浏览器的状态这次没有整理好",
      "助手这次操作不了网页",
      "伙伴任务的状态可能没对上",
      "有些对话可能还显示为进行中",
      "插件这次没有加载",
    ]);
    for (const notice of notices) {
      for (const part of ["该做什么：", "什么还是好的：", "原因：x"]) expect(notice.body).toContain(part);
    }
  });

  it("does not carry a key that was in the error into the card, or onto the standard error", async () => {
    const failures = new StartupFailures();
    expectLog('[Jinn Boot] step "model-runtime" did not finish');
    const stderr = vi.spyOn(console, "error");
    await failures.run("model-runtime", Promise.reject(new Error("request failed for api_key=sk-live-abcdefghijklmnop")), undefined);
    const body = failures.notices()[0]?.body ?? "";
    expect(body).not.toContain("sk-live-abcdefghijklmnop");
    expect(body).toMatch(/\[REDACTED:VALUE_[a-z2-7]{8}\]/);
    // A terminal keeps what it is shown: the error line is redacted the same way, and still says where it was thrown.
    const logged = stderr.mock.calls.flat().map(String).join("\n");
    expect(logged).toMatch(/api_key=\[REDACTED:VALUE_[a-z2-7]{8}\]/);
    expect(logged).not.toContain("sk-live-abcdefghijklmnop");
    expect(logged).toMatch(/\bat\s/);
    stderr.mockRestore();
  });

  it("does not carry a key that was in the error's stack onto the standard error either", async () => {
    // The frames were added to the line after the message was redacted, as they were (until 2026-12-13).
    const failures = new StartupFailures();
    expectLog('[Jinn Boot] step "extensions" did not finish');
    const stderr = vi.spyOn(console, "error");
    const error = new Error("could not load");
    error.stack = "Error: could not load\n    at load (file:///tmp/plugin/api_key=sk-live-abcdefghijklmnop/index.js:1:2)";
    await failures.run("extensions", Promise.reject(error), []);
    const logged = stderr.mock.calls.flat().map(String).join("\n");
    expect(logged).not.toContain("sk-live-abcdefghijklmnop");
    expect(logged).toContain("at load");
    stderr.mockRestore();
  });

  it("still opens, and still says why in the card, when the error itself cannot be read as text", async () => {
    // An object with no text form: quoting it throws. Until 2026-12-14 that second error escaped
    // `run`, and a step the app can open without became a start that could not go on.
    const unreadable = Object.create(null) as unknown;
    const failures = new StartupFailures();
    expectLog('[Jinn Boot] step "model-runtime" did not finish:');
    await expect(failures.run("model-runtime", Promise.reject(unreadable), "without")).resolves.toBe("without");
    const notice = failures.notices()[0];
    expect(notice?.title).toBe("模型这次没有准备好");
    expect(notice?.body).toContain("该做什么：");
    expect(notice?.body).toContain(`原因：（这段错误内容读不出来）`);
  });
});

describe("A start that cannot go on", () => {
  it("is said in a box in three parts, kept in a file next to the app's own data, and leaves with code 1", () => {
    const userDataDir = makeTempDir();
    const shown: { title: string; body: string }[] = [];
    const logFile = fatalStartupLogPath(userDataDir);
    const code = reportFatalStartup(new Error("数据库迁移第 9 步（目标表）没有完成，已原样退回。升级前的数据库副本：/Users/a/pre-upgrade.sqlite"), {
      logFile,
      appVersion: "2.0.0",
      show: (title, body) => shown.push({ title, body }),
    });

    expect(code).toBe(1);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.title).toBe("Jinn 没能启动");
    const body = shown[0]?.body ?? "";
    expect(body).toContain("发生了什么：Jinn 在启动时遇到错误，没能打开。");
    expect(body).toContain(`该做什么：重新打开一次。还是不行的话，把这份记录发给帮你维护的人：\n${logFile}`);
    expect(body).toContain("什么还是好的：对话、设置和记忆都还在原来的位置，没有因为这次失败被删除。");
    // The database's own words, with where its copy is: until 2026-12-13 they went to the standard error alone.
    expect(body).toContain("升级前的数据库副本：/Users/a/pre-upgrade.sqlite");

    const kept = readFileSync(logFile, "utf8");
    expect(kept).toContain("Jinn 2.0.0 没能启动");
    expect(kept).toContain("升级前的数据库副本：/Users/a/pre-upgrade.sqlite");
    // It holds paths and whatever the error said: for the person and whoever helps them, not every account on the machine.
    expect(statSync(logFile).mode & 0o777).toBe(0o600);
  });

  it("keeps no key that was in the error, in the file or in the box", () => {
    const userDataDir = makeTempDir();
    const shown: string[] = [];
    const logFile = fatalStartupLogPath(userDataDir);
    reportFatalStartup(new Error('provider rejected "apiKey": "sk-live-abcdefghijklmnop"'), {
      logFile,
      appVersion: "2.0.0",
      show: (_title, body) => shown.push(body),
    });
    expect(readFileSync(logFile, "utf8")).not.toContain("sk-live-abcdefghijklmnop");
    expect(shown[0]).not.toContain("sk-live-abcdefghijklmnop");
  });

  it("keeps the key out of the standard error too", () => {
    expectLog("[Jinn Boot] fatal startup error:");
    const stderr = vi.spyOn(console, "error");
    try {
      exitOnFatalStartup(new Error('provider rejected "apiKey": "sk-live-abcdefghijklmnop"'), {
        app: { getPath: () => makeTempDir(), getVersion: () => "2.0.0", exit: () => undefined },
        showErrorBox: () => undefined,
      });
      const logged = stderr.mock.calls.flat().map(String).join("\n");
      expect(logged).toMatch(/apiKey": "\[REDACTED:VALUE_[a-z2-7]{8}\]"/);
      expect(logged).not.toContain("sk-live-abcdefghijklmnop");
    } finally {
      stderr.mockRestore();
    }
  });

  it("still says why in the box when the record itself cannot be kept, and says on the standard error why it could not", () => {
    // A directory cannot be made inside a file.
    const notADir = join(makeTempDir(), "occupied");
    writeFileSync(notADir, "x");
    tempFiles.push(notADir);
    // Until 2026-12-14 the error that says why was dropped without a word.
    expectLog("[Jinn Boot] the startup error could not be kept in a file: EEXIST: file already exists, mkdir");
    const shown: { title: string; body: string }[] = [];
    const code = reportFatalStartup(new Error("no window could be made"), {
      logFile: fatalStartupLogPath(notADir),
      appVersion: "2.0.0",
      show: (title, body) => shown.push({ title, body }),
    });
    expect(code).toBe(1);
    expect(shown[0]?.body).toContain("该做什么：重新打开一次。还是不行的话，把下面的原因发给帮你维护的人。");
    expect(shown[0]?.body).toContain("原因：no window could be made");
  });

  it("still leaves when the box itself cannot be shown", () => {
    // Until 2026-12-13 a box that threw left the app with no window and no exit.
    expectLog("[Jinn Boot] the error box could not be shown");
    const logFile = fatalStartupLogPath(makeTempDir());
    const code = reportFatalStartup(new Error("nothing works"), {
      logFile,
      appVersion: "2.0.0",
      show: () => {
        throw new Error("dialog is gone");
      },
    });
    expect(code).toBe(1);
    expect(readFileSync(logFile, "utf8")).toContain("nothing works");
  });
});

describe("What the real app does with a start that cannot go on", () => {
  const userDataDir = makeTempDir();
  const fakeApp = {
    getPath: () => userDataDir,
    getVersion: () => "2.0.0",
    exit: (code: number) => exits.push(code),
  };
  const exits: number[] = [];
  const previous = process.env.JINN_STARTUP_ERROR_BOX;
  // The standard error is written to as before, and read here too. It stays visible to the suite's
  // own check on error output: a spy that swallowed it would have hidden what this is about.
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderr = vi.spyOn(console, "error");
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.JINN_STARTUP_ERROR_BOX;
    else process.env.JINN_STARTUP_ERROR_BOX = previous;
    exits.length = 0;
    stderr.mockRestore();
  });

  it("leaves with an error after the box was shown and the record kept", () => {
    const boxes: string[] = [];
    delete process.env.JINN_STARTUP_ERROR_BOX;
    expectLog("[Jinn Boot] fatal startup error:");
    exitOnFatalStartup(new Error("nothing works"), { app: fakeApp, showErrorBox: (_title, body) => boxes.push(body) });
    expect(boxes).toHaveLength(1);
    expect(readFileSync(fatalStartupLogPath(userDataDir), "utf8")).toContain("nothing works");
    // Whoever runs the app from a terminal still finds it there, as before.
    expect(stderr.mock.calls.flat().map(String).join(" ")).toContain("nothing works");
    expect(exits).toEqual([1]);
  });

  it("still leaves when the app's own directory cannot even be named", () => {
    // Until 2026-12-13 that threw before the exit was asked for, and the app stayed: no window, no end.
    expectLog("[Jinn Boot] fatal startup error:");
    expectLog("[Jinn Boot] the startup error could not be fully reported:");
    exitOnFatalStartup(new Error("nothing works"), {
      app: {
        getPath: () => {
          throw new Error("app is not ready");
        },
        getVersion: () => "2.0.0",
        exit: (code) => exits.push(code),
      },
      showErrorBox: () => undefined,
    });
    expect(exits).toEqual([1]);
  });

  it("still leaves, and still keeps a record, when the error itself cannot be read as text", () => {
    // Until 2026-12-14 the error was quoted for the standard error outside every guard, so an error
    // with no text form was thrown again before the exit was asked for.
    process.env.JINN_STARTUP_ERROR_BOX = "0";
    expectLog("[Jinn Boot] fatal startup error:");
    exitOnFatalStartup(Object.create(null) as unknown, { app: fakeApp, showErrorBox: () => undefined });
    expect(readFileSync(fatalStartupLogPath(userDataDir), "utf8")).toContain("（这段错误内容读不出来）");
    expect(exits).toEqual([1]);
  });

  it("keeps the record and leaves without a box when nobody is at the screen to dismiss one", () => {
    const boxes: string[] = [];
    process.env.JINN_STARTUP_ERROR_BOX = "0";
    expectLog("[Jinn Boot] fatal startup error:");
    exitOnFatalStartup(new Error("nothing works"), { app: fakeApp, showErrorBox: (_title, body) => boxes.push(body) });
    expect(boxes).toEqual([]);
    expect(readFileSync(fatalStartupLogPath(userDataDir), "utf8")).toContain("nothing works");
    expect(exits).toEqual([1]);
  });

  it("leaves the same way when the step that failed ran while the app was still loading, before anything was set to catch it", () => {
    // The app's own directory is made, and the single-instance lock taken, while the main module
    // loads. Until 2026-12-14 a failure there was thrown before the catch on "ready" existed: the
    // app sat in the Dock with no window, and kept no record.
    process.env.JINN_STARTUP_ERROR_BOX = "0";
    expectLog("[Jinn Boot] fatal startup error:");
    const started = startOrExit(
      (): boolean => {
        throw new Error("EACCES: permission denied, mkdir '/Users/a/Library/Application Support/@jinn/desktop'");
      },
      { app: fakeApp, showErrorBox: () => undefined },
    );
    expect(started).toBeUndefined();
    expect(readFileSync(fatalStartupLogPath(userDataDir), "utf8")).toContain("permission denied");
    expect(exits).toEqual([1]);
    // A step that does not fail gives what it made, and asks nothing of the app.
    expect(startOrExit(() => true, { app: fakeApp, showErrorBox: () => undefined })).toBe(true);
    expect(exits).toEqual([1]);
  });
});
