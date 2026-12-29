import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { LightAppKind, LightAppManifest } from "@shared/lightApps";

/**
 * The id is also the folder name: lowercase letters, digits and hyphens, so a manifest can never
 * name a file outside its own folder or a weird URL segment.
 */
export const LIGHT_APP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,48}$/u;

/** One folder under the apps directory, read as far as it could be. A broken one still appears. */
export interface LightAppEntry {
  readonly id: string;
  readonly dirPath: string;
  /** Null when the manifest could not be trusted; the entry then only carries the reason. */
  readonly manifest: LightAppManifest | null;
  readonly name: string;
  readonly description: string;
  readonly icon: string | null;
  readonly kind: LightAppKind;
  /** Why this folder cannot be used; null when it can. */
  readonly errorMessage: string | null;
}

interface ParsedManifest {
  readonly manifest: LightAppManifest | null;
  readonly error: string | null;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isInside(root: string, child: string): boolean {
  return child === root || child.startsWith(root + sep);
}

/**
 * Reads one manifest without trusting any field. Every rejection names what is wrong in words the
 * page can show; a single bad file must never stop the others from listing.
 */
function parseManifest(raw: unknown, dirName: string, dirPath: string): ParsedManifest {
  const reject = (error: string): ParsedManifest => ({ manifest: null, error });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return reject("app.json 不是一个对象。");
  const record = raw as Record<string, unknown>;

  if (record.schemaVersion !== 1) return reject("app.json 的 schemaVersion 必须是 1。");
  const id = text(record.id);
  if (!id) return reject("app.json 缺少 id。");
  if (!LIGHT_APP_ID_PATTERN.test(id)) return reject("id 只能由小写字母、数字和连字符组成，且以字母或数字开头（最长 49 个字符）。");
  if (id !== dirName) return reject(`id「${id}」与目录名「${dirName}」不一致。`);
  const name = text(record.name);
  if (!name) return reject("app.json 缺少 name。");
  if (typeof record.description !== "string") return reject("app.json 缺少 description。");
  const kind = record.kind;
  if (kind !== "static" && kind !== "service") return reject("kind 只能是 static 或 service。");

  const icon = text(record.icon) ?? undefined;
  const entry = text(record.entry) ?? undefined;
  const command = text(record.command) ?? undefined;
  const healthPath = text(record.healthPath) ?? undefined;
  if (healthPath && !healthPath.startsWith("/")) return reject("healthPath 必须以 / 开头。");

  let args: readonly string[] | undefined;
  if (record.args !== undefined) {
    if (!Array.isArray(record.args) || !record.args.every((arg) => typeof arg === "string")) {
      return reject("args 必须是字符串数组。");
    }
    args = record.args as readonly string[];
  }

  let startupTimeoutMs: number | undefined;
  if (record.startupTimeoutMs !== undefined) {
    if (typeof record.startupTimeoutMs !== "number" || !Number.isFinite(record.startupTimeoutMs) || record.startupTimeoutMs <= 0) {
      return reject("startupTimeoutMs 必须是正数。");
    }
    startupTimeoutMs = Math.floor(record.startupTimeoutMs);
  }

  if (kind === "static" && entry && !isInside(dirPath, resolve(dirPath, entry))) {
    return reject("entry 必须指向应用目录内的文件。");
  }
  if (kind === "service" && !command) return reject("service 类型必须提供 command。");

  let metadata: Readonly<Record<string, unknown>> | undefined;
  if (record.metadata !== undefined) {
    if (typeof record.metadata !== "object" || record.metadata === null || Array.isArray(record.metadata)) {
      return reject("metadata 必须是 JSON 对象。");
    }
    metadata = record.metadata as Readonly<Record<string, unknown>>;
  }

  return {
    manifest: {
      schemaVersion: 1,
      id,
      name,
      description: record.description,
      kind,
      ...(icon ? { icon } : {}),
      ...(entry ? { entry } : {}),
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(healthPath ? { healthPath } : {}),
      ...(startupTimeoutMs ? { startupTimeoutMs } : {}),
      ...(metadata ? { metadata } : {}),
    },
    error: null,
  };
}

function brokenEntry(name: string, dirPath: string, errorMessage: string): LightAppEntry {
  return {
    id: name,
    dirPath,
    manifest: null,
    name,
    description: "这个应用目录暂时不能使用。",
    icon: null,
    kind: "static",
    errorMessage,
  };
}

/**
 * Scans the apps directory. It holds no runtime state: a folder is a light app only when it has an
 * `app.json`, and that file alone decides what the app is.
 */
export class LightAppRegistry {
  constructor(private readonly appsDir: string) {}

  list(): readonly LightAppEntry[] {
    let names: readonly string[];
    try {
      names = readdirSync(this.appsDir);
    } catch (error) {
      // No apps directory yet is an empty list, not a failure.
      if (isMissing(error)) return [];
      throw error;
    }
    return names
      .filter((name) => !name.startsWith("."))
      .map((name) => this.readOne(name))
      .filter((entry): entry is LightAppEntry => entry !== null)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** One app by id; null when there is no such folder, or it is not a light app. */
  find(id: string): LightAppEntry | null {
    if (!LIGHT_APP_ID_PATTERN.test(id)) return null;
    return this.readOne(id);
  }

  private readOne(name: string): LightAppEntry | null {
    const dirPath = join(this.appsDir, name);
    try {
      if (!statSync(dirPath).isDirectory()) return null;
    } catch {
      return null;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dirPath, "app.json"), "utf8")) as unknown;
    } catch (error) {
      if (isMissing(error)) return null; // a folder without app.json is not a light app
      return brokenEntry(name, dirPath, `app.json 读不出来：${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = parseManifest(raw, name, dirPath);
    if (!parsed.manifest) return brokenEntry(name, dirPath, parsed.error ?? "app.json 无效。");
    return {
      id: parsed.manifest.id,
      dirPath,
      manifest: parsed.manifest,
      name: parsed.manifest.name,
      description: parsed.manifest.description,
      icon: parsed.manifest.icon ?? null,
      kind: parsed.manifest.kind,
      errorMessage: null,
    };
  }
}
