import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ChromeProfileErrorCode =
  | "chrome_not_found"
  | "chrome_launch_failed"
  | "chrome_cleanup_failed"
  | "profile_locked"
  | "cdp_timeout"
  | "invalid_identity_id";

/** A failure the browser runtime can name: what happened, and which stage it happened at. */
export class ChromeProfileError extends Error {
  readonly code: ChromeProfileErrorCode;

  constructor(code: ChromeProfileErrorCode, message: string) {
    super(message);
    this.name = "ChromeProfileError";
    this.code = code;
  }
}

/**
 * Where the real Chrome binary lives. An explicit path (`JINN_CHROME_PATH` or `override`) wins;
 * otherwise the standard install locations of this platform are tried. The user's own Chrome data
 * directory is never touched here — only the executable is located.
 */
export function resolveChromeExecutable(override?: string): string {
  const explicit = override?.trim() || process.env.JINN_CHROME_PATH?.trim();
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    throw new ChromeProfileError("chrome_not_found", `找不到配置的 Chrome 可执行文件：${explicit}`);
  }
  for (const candidate of chromeExecutableCandidates()) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new ChromeProfileError(
    "chrome_not_found",
    "找不到本机 Google Chrome。请安装 Google Chrome，或用环境变量 JINN_CHROME_PATH 指定可执行文件路径；当前浏览器操作没有执行。",
  );
}

export function chromeExecutableCandidates(): readonly string[] {
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ];
  }
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env.LOCALAPPDATA ?? "";
    return [
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      localAppData ? join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
    ].filter((item) => item.length > 0);
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/local/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
}
