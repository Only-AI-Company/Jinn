import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChromeProfileSyncSummary, ChromeSyncOptions, ChromeSyncResult } from "@shared/browser";
import type { BrowserIdentityStore, SyncedChromeBookmarkInput } from "./browserIdentityStore";
import { isSharedAuthOrLocalDomain, normalizeSiteUrlAndDomain } from "./browserUrl";

export interface DiscoveredChromeProfile {
  readonly dirName: string;
  readonly fullPath: string;
  readonly name: string;
  readonly accountHint?: string;
}

const SKIP_PROFILE_DIRS = new Set(["System Profile", "Guest Profile", "Avatars", "Snapshots"]);

/** Returns the standard OS user-data directory for Google Chrome. */
export function defaultSystemChromeDir(): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Google", "Chrome");
  }
  if (process.platform === "win32") {
    return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Google", "Chrome", "User Data");
  }
  return join(homedir(), ".config", "google-chrome");
}

function formatChromeAccessError(chromeDir: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EPERM" || code === "EACCES") {
    return new Error(
      `无法读取本机 Chrome 目录（${chromeDir}）：macOS 隐私保护拦截了访问。请点击「选择 Chrome 目录」重新授权，或在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」允许 Jinn 后重试；你的日常 Chrome 与现有配置均未受影响。`,
    );
  }
  if (code === "ENOENT") {
    return new Error(
      `未找到本机 Chrome 数据目录（${chromeDir}）。请确认已安装 Google Chrome 或点击「选择 Chrome 目录」指定位置；你的现有配置未受影响。`,
    );
  }
  const msg = error instanceof Error ? error.message : String(error);
  return new Error(`读取本机 Chrome 目录失败：${msg}；你的日常 Chrome 与现有配置未受影响。`);
}

/** Discovers all real Chrome user profiles inside `chromeDir` from `Local State` + profile subdirectories. */
export function discoverChromeProfiles(chromeDir: string): readonly DiscoveredChromeProfile[] {
  let entries: string[];
  try {
    entries = readdirSync(chromeDir);
  } catch (error) {
    throw formatChromeAccessError(chromeDir, error);
  }

  const infoCache = new Map<string, { readonly name?: string; readonly userName?: string; readonly gaiaName?: string }>();
  const localStatePath = join(chromeDir, "Local State");
  if (existsSync(localStatePath)) {
    try {
      const parsed = JSON.parse(readFileSync(localStatePath, "utf8")) as {
        readonly profile?: { readonly info_cache?: Record<string, Record<string, unknown>> };
      };
      const rawCache = parsed?.profile?.info_cache;
      if (rawCache && typeof rawCache === "object") {
        for (const [dirName, raw] of Object.entries(rawCache)) {
          if (!raw || typeof raw !== "object") continue;
          infoCache.set(dirName, {
            name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : undefined,
            userName: typeof raw.user_name === "string" && raw.user_name.trim() ? raw.user_name.trim() : undefined,
            gaiaName: typeof raw.gaia_name === "string" && raw.gaia_name.trim() ? raw.gaia_name.trim() : undefined,
          });
        }
      }
    } catch {
      // Fall back to directory inspection if Local State is temporarily locked or malformed.
    }
  }

  const dirNames = new Set<string>();
  for (const dirName of infoCache.keys()) {
    if (!SKIP_PROFILE_DIRS.has(dirName) && existsSync(join(chromeDir, dirName))) dirNames.add(dirName);
  }
  for (const entry of entries) {
    if (SKIP_PROFILE_DIRS.has(entry)) continue;
    if (entry !== "Default" && !/^Profile \d+$/u.test(entry)) continue;
    const full = join(chromeDir, entry);
    try {
      if (statSync(full).isDirectory()) dirNames.add(entry);
    } catch {
      // Ignore unreadable entries
    }
  }

  const ordered = Array.from(dirNames).sort((a, b) => {
    if (a === "Default") return -1;
    if (b === "Default") return 1;
    return a.localeCompare(b, undefined, { numeric: true });
  });

  return ordered.map((dirName) => {
    const meta = infoCache.get(dirName);
    const displayName = meta?.name || meta?.gaiaName || (dirName === "Default" ? "Personal" : dirName);
    return {
      dirName,
      fullPath: join(chromeDir, dirName),
      name: displayName.slice(0, 64),
      ...(meta?.userName ? { accountHint: meta.userName.slice(0, 120) } : {}),
    };
  });
}

interface ChromeBookmarkNode {
  readonly type?: string;
  readonly name?: string;
  readonly url?: string;
  readonly children?: readonly ChromeBookmarkNode[];
}

/** Extracts all http/https bookmarks from a Chrome profile's `Bookmarks` JSON file. */
export function extractChromeBookmarks(profileDir: string, chromeProfileDirName: string): readonly SyncedChromeBookmarkInput[] {
  const filePath = join(profileDir, "Bookmarks");
  if (!existsSync(filePath)) return [];
  let parsed: { readonly roots?: Record<string, ChromeBookmarkNode> };
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as { readonly roots?: Record<string, ChromeBookmarkNode> };
  } catch {
    return [];
  }
  const roots = parsed?.roots;
  if (!roots || typeof roots !== "object") return [];

  const results: SyncedChromeBookmarkInput[] = [];
  const seenKeys = new Set<string>();

  const walk = (node: ChromeBookmarkNode | undefined, trail: readonly string[]): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "url" && typeof node.url === "string") {
      if (!/^https?:\/\//iu.test(node.url.trim())) return;
      try {
        const { url, domain } = normalizeSiteUrlAndDomain(node.url);
        if (isSharedAuthOrLocalDomain(domain)) return;
        const bookmarkKey = createHash("sha256").update(`${chromeProfileDirName}|${url}`).digest("hex");
        if (seenKeys.has(bookmarkKey)) return;
        seenKeys.add(bookmarkKey);
        results.push({
          bookmarkKey,
          name: (typeof node.name === "string" && node.name.trim() ? node.name.trim() : domain).slice(0, 80),
          url,
          domain,
          folder: trail.join(" / ").slice(0, 120),
        });
      } catch {
        // Skip non-http schemes (chrome://, javascript:, etc.)
      }
      return;
    }
    if (Array.isArray(node.children)) {
      const nextTrail =
        typeof node.name === "string" && node.name.trim() ? [...trail, node.name.trim()] : trail;
      for (const child of node.children) walk(child, nextTrail);
    }
  };

  for (const key of ["bookmark_bar", "other", "synced"]) {
    walk(roots[key], []);
  }
  return results;
}

/**
 * Synchronizes Chrome profile names and bookmarks from an explicitly user-authorized Chrome data
 * directory into Jinn's registry. Never reads Chrome's `Cookies` database, never touches everyday
 * Chrome, and never retires or overwrites Jinn's existing identities.
 */
export async function syncFromSystemChrome(
  identityStore: BrowserIdentityStore,
  options?: ChromeSyncOptions,
): Promise<ChromeSyncResult> {
  const chromeDir = options?.chromeDir?.trim() || identityStore.getAuthorizedChromeDir();
  if (!chromeDir) {
    throw new Error(
      "尚未授权本机 Chrome 目录。请先点击「选择 Chrome 目录」明确授权后再同步；你的日常 Chrome 与现有配置均未受影响。",
    );
  }
  const discovered = discoverChromeProfiles(chromeDir);
  if (discovered.length === 0) {
    throw new Error(
      `在「${chromeDir}」下没有发现可用的 Chrome 身份目录（Default / Profile N）。请确认选中的是 Chrome 的 User Data 根目录；现有配置未受影响。`,
    );
  }
  identityStore.setAuthorizedChromeDir(chromeDir);

  const syncBookmarks = options?.syncBookmarks !== false;
  const targetOnlyId = options?.profileId?.trim() || undefined;
  const syncedAt = new Date().toISOString();
  const summaries: ChromeProfileSyncSummary[] = [];

  let targets: readonly DiscoveredChromeProfile[] = discovered;
  if (targetOnlyId) {
    const existing = identityStore.findProfile(targetOnlyId);
    if (!existing) throw new Error(`未找到浏览器身份「${targetOnlyId}」。`);
    if (!existing.chromeProfileDir) {
      throw new Error(`身份「${existing.name}」尚未关联本机 Chrome 目录，请先运行一次「一键同步全部」自动匹配。`);
    }
    const matched = discovered.find((d) => d.dirName === existing.chromeProfileDir);
    if (!matched) {
      throw new Error(`在本机 Chrome 中未找到身份「${existing.name}」对应的目录「${existing.chromeProfileDir}」。`);
    }
    targets = [matched];
  }

  for (const chromeProf of targets) {
    const matched = identityStore.ensureSyncedChromeProfile({
      chromeProfileDir: chromeProf.dirName,
      name: chromeProf.name,
      accountHint: chromeProf.accountHint,
      syncedAt,
    });

    let bookmarksAdded = 0;
    let bookmarksUpdated = 0;
    let bookmarksRemoved = 0;
    if (syncBookmarks) {
      const extracted = extractChromeBookmarks(chromeProf.fullPath, chromeProf.dirName);
      const diff = identityStore.replaceSyncedBookmarks(matched.profile.id, extracted);
      bookmarksAdded = diff.added;
      bookmarksUpdated = diff.updated;
      bookmarksRemoved = diff.removed;
    }

    summaries.push({
      profileId: matched.profile.id,
      profileName: matched.profile.name,
      chromeProfileDir: chromeProf.dirName,
      created: matched.created,
      bookmarksAdded,
      bookmarksUpdated,
      bookmarksRemoved,
      warnings: [],
    });
  }

  const snapshot = identityStore.markChromeSyncCompleted(syncedAt);
  return { chromeDir, syncedAt, profiles: summaries, snapshot };
}
