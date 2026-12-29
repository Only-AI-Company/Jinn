import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { catchWhatEscapes, reportFatalStartup, StartupFailures } from "../src/main/lifecycle/startupFailures";
import { expectLog } from "./helpers/strictLogs";

/**
 * What no `try` holds while the app's main module is loading, and what a start that cannot go on
 * says. Until 2026-12-14 a module that threw while it was read had nothing to receive it, a long
 * reason was shown whole in a card, and the box showed one line of a reason it had kept nowhere.
 */

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-startup-guard-"));
  tempDirs.push(dir);
  return dir;
}

describe("What escapes while the main module loads", () => {
  it("is received by what the first import installs, and let go of once the module has loaded", () => {
    const received: unknown[] = [];
    const before = new Set(process.listeners("uncaughtException"));
    const release = catchWhatEscapes((error) => received.push(error));
    const installed = process.listeners("uncaughtException").filter((listener) => !before.has(listener));
    expect(installed).toHaveLength(1);
    // What Node hands an uncaught exception to: called as it would be, since throwing one for real
    // would also reach every other listener of the test runner.
    const error = new Error("a native binding that did not load");
    installed[0]!(error, "uncaughtException");
    expect(received).toEqual([error]);
    release();
    expect(process.listeners("uncaughtException").filter((listener) => listener === installed[0])).toEqual([]);
  });
});

describe("What a start says of a long reason, and of one it kept nowhere", () => {
  it("keeps a card to a reason that can be read, and says that the rest was left out", async () => {
    expectLog('[Jinn Boot] step "extensions" did not finish');
    const failures = new StartupFailures();
    await failures.run("extensions", Promise.reject(new Error("x".repeat(5_000))), undefined);
    const [notice] = failures.notices();
    expect(notice?.body).toContain("（后面的内容省略）");
    expect(notice?.body.length).toBeLessThan(600);
  });

  it("shows the whole reason in the box when no record could be kept, and says when there is none", () => {
    expectLog("the startup error could not be kept in a file");
    const shown: string[] = [];
    // A place that is a file: no directory can be made in it, so nothing can be kept there.
    const notADirectory = join(makeTempDir(), "occupied");
    writeFileSync(notADirectory, "");
    const logFile = join(notADirectory, "startup-error.log");
    reportFatalStartup(new Error("first line\nsecond line says where"), { logFile, appVersion: "0.0.0", show: (_title, body) => shown.push(body) });
    expect(shown[0]).toContain("把下面的原因发给帮你维护的人");
    // Until 2026-12-14 only the first line was shown, of a reason kept nowhere else.
    expect(shown[0]).toContain("原因：first line\nsecond line says where");

    shown.length = 0;
    // A reason that says nothing is said to be unreadable (until 2026-12-14 the box read `原因：` with nothing after it).
    reportFatalStartup(new Error("   "), { logFile: join(makeTempDir(), "startup-error.log"), appVersion: "0.0.0", show: (_title, body) => shown.push(body) });
    expect(shown[0]).toContain("原因：（这段错误内容读不出来）");
  });
});
