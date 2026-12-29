import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BrowserProfileView, BrowserSiteBindingView } from "@shared/browser";
import { normalizeStoredBrowserProfiles } from "./browserRouteResolver";

export const DEFAULT_PROFILE_ID = "default";
export const ANONYMOUS_PROFILE_ID = "anonymous";

/** What `userData/jinn/browser-identities.json` holds. */
export interface StoredBrowserIdentityData {
  readonly schemaVersion: 1;
  readonly defaultProfileId: string;
  readonly authorizedChromeDir?: string;
  readonly lastChromeSyncAt?: string;
  readonly profiles: BrowserProfileView[];
  readonly sites: BrowserSiteBindingView[];
  readonly threadProfiles?: Record<string, string>;
  readonly retiredDefaultProfile?: boolean;
}

export function nowIso(): string { return new Date().toISOString(); }

/** The two identities every install starts with: a persistent default and an ephemeral one with nothing kept. */
export function builtInProfiles(): BrowserProfileView[] {
  const ts = nowIso();
  return [
    { id: DEFAULT_PROFILE_ID, name: "默认身份", mode: "isolated-partition", accountHint: "Jinn 内置持久化浏览器分区", builtIn: true, createdAt: ts, updatedAt: ts },
    { id: ANONYMOUS_PROFILE_ID, name: "匿名无痕", mode: "anonymous", accountHint: "不保留任何登录态，适合查公开竞品与检索", builtIn: true, createdAt: ts, updatedAt: ts },
  ];
}

/**
 * The identities file itself: read once, written atomically with owner-only permissions.
 * Kept apart from what the identities mean, so the store reads as rules rather than file handling.
 */
export class BrowserIdentityFile {
  private cache: StoredBrowserIdentityData | null = null;

  constructor(readonly path: string) {}

  /** The file as it stands: a missing or broken file reads as a fresh install, never as an error. */
  read(): StoredBrowserIdentityData {
    if (this.cache) return this.cache;
    if (existsSync(this.path)) {
      try {
        const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<StoredBrowserIdentityData>;
        if (parsed && typeof parsed === "object" && Array.isArray(parsed.profiles)) {
          this.cache = this.ensure({
            schemaVersion: 1,
            defaultProfileId: typeof parsed.defaultProfileId === "string" ? parsed.defaultProfileId : DEFAULT_PROFILE_ID,
            ...(typeof parsed.authorizedChromeDir === "string" && parsed.authorizedChromeDir.trim()
              ? { authorizedChromeDir: parsed.authorizedChromeDir.trim() }
              : {}),
            ...(typeof parsed.lastChromeSyncAt === "string" && parsed.lastChromeSyncAt.trim()
              ? { lastChromeSyncAt: parsed.lastChromeSyncAt.trim() }
              : {}),
            ...(parsed.retiredDefaultProfile === true ? { retiredDefaultProfile: true } : {}),
            profiles: parsed.profiles,
            sites: Array.isArray(parsed.sites) ? parsed.sites : [],
            ...(parsed.threadProfiles && typeof parsed.threadProfiles === "object"
              ? { threadProfiles: parsed.threadProfiles }
              : {}),
          });
          return this.cache;
        }
      } catch {
        // A file that cannot be read is left as it is; the app opens with the built-ins.
      }
    }
    this.cache = this.ensure({
      schemaVersion: 1,
      defaultProfileId: DEFAULT_PROFILE_ID,
      profiles: builtInProfiles(),
      sites: [],
    });
    return this.cache;
  }

  write(data: StoredBrowserIdentityData): StoredBrowserIdentityData {
    const normalized = this.ensure(data);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tempPath = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      chmodSync(tempPath, 0o600);
      renameSync(tempPath, this.path);
      chmodSync(this.path, 0o600);
    } finally {
      try {
        if (existsSync(tempPath)) unlinkSync(tempPath);
      } catch {
        // Cleanup only: the write itself either landed or threw.
      }
    }
    this.cache = normalized;
    return normalized;
  }

  private ensure(data: StoredBrowserIdentityData): StoredBrowserIdentityData {
    const { profiles, defaultProfileId } = normalizeStoredBrowserProfiles(
      data.profiles,
      data.defaultProfileId,
      builtInProfiles(),
      data.retiredDefaultProfile,
    );
    const validIds = new Set(profiles.map((item) => item.id));
    const sites = data.sites.filter((site) => validIds.has(site.profileId));
    const threadProfiles: Record<string, string> = {};
    if (data.threadProfiles && typeof data.threadProfiles === "object") {
      for (const [tid, pid] of Object.entries(data.threadProfiles).slice(-100)) {
        if (tid && typeof pid === "string" && validIds.has(pid)) threadProfiles[tid] = pid;
      }
    }
    const stillRetired = Boolean(data.retiredDefaultProfile && !validIds.has(DEFAULT_PROFILE_ID));
    return {
      schemaVersion: 1,
      defaultProfileId,
      ...(data.authorizedChromeDir ? { authorizedChromeDir: data.authorizedChromeDir } : {}),
      ...(data.lastChromeSyncAt ? { lastChromeSyncAt: data.lastChromeSyncAt } : {}),
      ...(stillRetired ? { retiredDefaultProfile: true } : {}),
      profiles,
      sites,
      ...(Object.keys(threadProfiles).length > 0 ? { threadProfiles } : {}),
    };
  }
}
