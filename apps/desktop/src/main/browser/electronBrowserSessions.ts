import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { app, session as electronSession, type Session, type WebContents } from "electron";
import type { BrowserProfileView } from "@shared/browser";
import { partitionIdForProfile } from "./browserIdentityStore";

const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  "clipboard-sanitized-write",
  "clipboard-read",
  "fullscreen",
  "pointerLock",
  "loopback-network",
]);

const OAUTH_HOST_OR_PATH_RE =
  /(?:^|\.)(?:accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|login\.live\.com|auth0\.com|okta\.com|slack\.com|notion\.so|notion\.com|github\.com)(?:\/(?:o\/oauth|oauth|signin|v\d+\/signin|login|authorize)|$)|\/(?:o\/oauth|oauth2?|auth|authorize|saml|sso|signin)(?:\/|\?|$)/iu;

let appUserAgentNormalized = false;

/**
 * Keeps Electron's native identity (`Chrome/<ver> Electron/<ver> Safari/537.36`) while stripping
 * ONLY the app name token (`@jinn/desktop/...` / `Jinn/...`).
 *
 * Verified against Orca (Electron 45.6.1): Cloudflare Turnstile requires documents and Web Workers
 * to share the exact same `app.userAgentFallback`.
 */
export function normalizeNativeElectronUserAgent(rawUa: string): string {
  if (!rawUa.trim()) return rawUa;
  return rawUa.replace(
    /(\(KHTML, like Gecko\)\s+)(?:[^\s]+\s+)+?(Chrome\/[\d.]+\s+Electron\/[\d.]+\s+Safari\/[\d.]+)/u,
    "$1$2",
  );
}

/** Applies the coherent native Electron UA once app-wide so pages and Web Workers never disagree. */
export function applyAppWideNativeBrowserUserAgent(): string {
  const current = app.userAgentFallback;
  if (appUserAgentNormalized) return current;
  appUserAgentNormalized = true;
  const normalized = normalizeNativeElectronUserAgent(current);
  if (normalized && normalized !== current) {
    try {
      electronSession.defaultSession.setUserAgent(current);
      app.userAgentFallback = normalized;
    } catch {
      // Ignore if called before defaultSession is ready in unit contexts.
    }
  }
  return normalized || current;
}

/**
 * Determines whether a `window.open` request should open as a native child `BrowserWindow`
 * sharing the same session partition (preserving `window.opener` for OAuth/SSO popups).
 */
export function shouldOpenAsNativePopupWindow(details: {
  readonly url: string;
  readonly frameName: string;
  readonly disposition: string;
  readonly features: string;
}): boolean {
  if (details.disposition === "new-window") return true;
  if (/(?:^|,|\s)(?:popup|width=|height=|left=|top=)/iu.test(details.features)) return true;
  const trimmedName = details.frameName.trim();
  if (trimmedName && !/^_(?:blank|self|top|parent)$/iu.test(trimmedName)) return true;
  if (details.url && OAUTH_HOST_OR_PATH_RE.test(details.url)) return true;
  return false;
}

/** A file a page sent for downloading. */
export interface BrowserSessionDownloadInfo {
  readonly fileName: string;
  readonly savePath: string;
  readonly at: string;
}

export interface ProfileSessionManagerCallbacks {
  /** Where a file a page sends for downloading goes: the directory of the day it downloads. */
  readonly userDataDir: string;
  readonly outputDir: (scope?: string) => string;
  readonly downloadScope?: (contents: WebContents) => string | undefined;
  readonly onDownloadStarted?: (fileName: string, savePath: string, scope?: string) => void;
  /** `receipt` is null when the download was cancelled or interrupted. */
  readonly onDownloadFinished?: (receipt: BrowserSessionDownloadInfo | null, savePath: string, scope?: string) => void;
}

/**
 * Configures and caches one isolated `Electron.Session` per browser identity partition.
 * Persistent identities live permanently in `userData/Partitions/<partitionName>/`;
 * the anonymous identity uses an in-memory partition with zero disk persistence.
 */
export class ElectronBrowserSessionRegistry {
  private readonly configured = new Map<string, Session>();

  constructor(private readonly callbacks: ProfileSessionManagerCallbacks) {}

  ensureSession(profile: Pick<BrowserProfileView, "id" | "mode">, threadId?: string): Session {
    const base = partitionIdForProfile(profile);
    const suffix = threadId && createHash("sha256").update(threadId).digest("hex");
    const partition = suffix ? base + "/" + suffix : base;
    const existing = this.configured.get(partition);
    if (existing) return existing;

    applyAppWideNativeBrowserUserAgent();
    const ses = suffix && base.startsWith("persist:")
      ? electronSession.fromPath(join(this.conversationDir(base), suffix))
      : electronSession.fromPartition(partition);
    this.configureSession(ses);
    this.configured.set(partition, ses);
    return ses;
  }

  getIfConfigured(profile: Pick<BrowserProfileView, "id" | "mode">): Session | undefined {
    return this.configured.get(partitionIdForProfile(profile));
  }

  async clearSessionData(profile: Pick<BrowserProfileView, "id" | "mode">): Promise<void> {
    const base = partitionIdForProfile(profile);
    const sessions = new Set([this.ensureSession(profile)]);
    for (const [key, ses] of this.configured) if (key.startsWith(base + "/")) sessions.add(ses);
    if (base.startsWith("persist:")) {
      const dir = this.conversationDir(base);
      for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
        if (entry.isDirectory() && /^[a-f0-9]{64}$/u.test(entry.name)) {
          sessions.add(electronSession.fromPath(join(dir, entry.name)));
        }
      }
    }
    for (const ses of sessions) {
      await ses.clearStorageData();
      await ses.clearCache();
      ses.flushStorageData();
    }
  }

  private conversationDir(base: string): string {
    return join(this.callbacks.userDataDir, "Partitions", base.slice("persist:".length), "conversations");
  }

  private configureSession(ses: Session): void {
    ses.setPermissionCheckHandler((_webContents, permission) => ALLOWED_PERMISSIONS.has(permission));
    ses.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission));
    });

    // Keep Electron's genuine browser identity (app token stripped app-wide, `Electron/` kept).
    // Google sign-in rejects spoofed pure-Chrome User-Agent/Sec-CH-UA ("This browser or app may
    // not be secure") while accepting this native identity, so never rewrite headers per host.

    // Downloads never open a system dialog and never overwrite: each one is saved under its own name.
    ses.on("will-download", (_event, item, contents) => {
      const scope = this.callbacks.downloadScope?.(contents);
      const directory = this.callbacks.outputDir(scope);
      mkdirSync(directory, { recursive: true });
      const savePath = join(directory, unusedFileName(directory, item.getFilename()));
      item.setSavePath(savePath);
      const fileName = basename(savePath);
      this.callbacks.onDownloadStarted?.(fileName, savePath, scope);
      item.once("done", (_doneEvent, state) => {
        this.callbacks.onDownloadFinished?.(
          state === "completed" ? { fileName, savePath, at: new Date().toISOString() } : null,
          savePath, scope,
        );
      });
    });
  }
}

const MAX_NAME_LENGTH = 120;

/** The page's own file name, made safe and, taken already, numbered ("report (2).csv"). */
function unusedFileName(directory: string, rawName: string): string {
  const clean = basename(rawName.replace(/\\/gu, "/")).replace(/[^\w.\-\u4e00-\u9fa5 ()]/gu, "_").trim();
  const stem = (clean.replace(/\.[^.]*$/u, "") || `download-${Date.now()}`).slice(0, MAX_NAME_LENGTH);
  const ext = (clean.match(/\.[^.]*$/u)?.[0] ?? "").slice(0, 16);
  let candidate = `${stem}${ext}`;
  for (let n = 2; existsSync(join(directory, candidate)); n += 1) candidate = `${stem} (${n})${ext}`;
  return candidate;
}
