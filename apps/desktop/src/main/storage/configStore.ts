import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AppConfig, McpExposureMode, McpServerTrust, PartnerConfig } from "@shared/domain";
import { mergePartner, type PartnerUpsert, partnerPromptPath, assertPartnerList } from "./partnerConfig";
import { resolveNativeRealpathWithTail } from "../safety/pathPolicy";
import {
  ensureJsonFileSync,
  readJsonFileSyncOrDefault,
  withFileLockSync,
  writeJsonFileSync,
  writeTextFileAtomic,
} from "./atomicJsonStore";
import {
  DEFAULT_APP_CONFIG,
  DEFAULT_BOSS_PROMPT,
  DEFAULT_MEMORY_MD,
  DEFAULT_PARTNERS,
  DEFAULT_MAIN_PROMPT_FILE,
  DEFAULT_WORKER_PROMPTS,
  LEGACY_DEFAULT_BOSS_PROMPTS,
  LEGACY_DEFAULT_MEMORY_MD,
  LEGACY_DEFAULT_WORKER_PROMPTS,
  sanitizeSlug,
} from "./configDefaults";
import type { JinnPaths } from "./paths";
import type { SkillDeleteImpact, SkillResourcePreview } from "@shared/skills";
import {
  createPersonalSkill,
  personalSkillImpact,
  readPersonalSkill,
  readSkillDocument,
  readSkillResourceFile,
  restoreTrashedSkill,
  skillFilePolicy,
  skillTree,
  trashPersonalSkill,
  updatePersonalSkill,
  type SkillFilePolicy,
} from "./skillFiles";

export interface PiSettingsFile {
  readonly packages: readonly string[];
  readonly extensions: readonly string[];
  readonly disabledPackages?: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerEntryConfig>>;
  /** Also offer the boss the skills other tools on this machine keep (`~/.agents/skills` and the like). Off by default. */
  readonly includeGlobalSkills?: boolean;
}

export type { McpExposureMode };

export interface McpServerEntryConfig {
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  /** Where a local (stdio) server may write beyond temporary directories; nothing else, unless listed. */
  readonly writableRoots?: readonly string[];
  /** How this server's tools are exposed to the model. Defaults to `deferred` when omitted. */
  readonly exposure?: McpExposureMode;
  /** Short service description used by `tool_search` namespace indexing. */
  readonly description?: string;
  /** Optional per-tool exposure overrides keyed by raw MCP tool name. */
  readonly toolExposure?: Readonly<Record<string, McpExposureMode>>;
  /** `standard` (default): regular calls run unasked; irreversibly outward calls still ask. `strict`: every non-read-only call asks. */
  readonly trust?: McpServerTrust;
  readonly enabled: boolean;
}

// Kept on configStore's public surface: existing main-process modules import it from here.

export type { PartnerUpsert } from "./partnerConfig";

type PartnerSources = Readonly<Record<string, string>>;
type StoredPartner = PartnerConfig & { readonly capabilitySources?: PartnerSources };

/**
 * Human-editable `~/.jinn` state (config, partners, prompts, memory, skills, Pi settings).
 * All JSON reads go through the corrupt-file protection: an unreadable file is backed up as
 * `.corrupt-<ts>`, reported as a startup warning, and the store keeps running on defaults —
 * never crashing the app, never silently resetting the user's original bytes.
 */
export class ConfigStore {
  private resolvePartnerSources?: (partner: PartnerConfig) => PartnerSources;

  setPartnerSourceResolver(resolve: (partner: PartnerConfig) => PartnerSources): void {
    this.resolvePartnerSources = resolve;
  }

  partnerSources(id: string): PartnerSources {
    return this.storedPartners().find(partner => partner.id === id)?.capabilitySources ?? {};
  }

  constructor(private readonly paths: JinnPaths) {}

  getPaths(): JinnPaths {
    return this.paths;
  }

  ensureInitialized(builtinPackagePaths: readonly string[] = []): void {
    const dirs = [
      this.paths.homeDir,
      this.paths.partnersDir,
      this.paths.piAgentDir,
      this.paths.memoryDir,
      this.paths.skillsDir,
      this.paths.appsDir,
      this.paths.extensionsDir,
      this.paths.sessionsDir,
      this.paths.blobsDir,
      this.paths.userDataDir,
    ];
    for (const dir of dirs) {
      mkdirSync(dir, { recursive: true });
    }

    withFileLockSync(this.paths.partnersFile, () => this.recoverPartnerUpsert());

    // Creation of the initial files happens inside each file's lock.
    ensureJsonFileSync(this.paths.configFile, DEFAULT_APP_CONFIG);
    // S1 松绑 (Owner 2026-12-19): the legacy default of one concurrent rhythm was a restriction the
    // person lifted. Any install that still carries the old unmigrated shape (value 1 without the
    // flag) moves up exactly once; a 1 set deliberately afterwards sticks. Read-modify-write holds
    // the config file lock so a concurrent updateConfig cannot interleave (I-3).
    // Known limitation (S1 review R-5): the old default and a deliberate 1 are indistinguishable in
    // an old config.json, so a deliberately chosen 1 set BEFORE this migration is lifted to 3 once —
    // the person has to set it back on the goals page. Documented in design-spec §4.1.
    withFileLockSync(this.paths.configFile, () => {
      const rawConfig = readJsonFileSyncOrDefault<Record<string, unknown>>(this.paths.configFile, {});
      if (rawConfig.maxConcurrentRhythms === 1 && rawConfig.legacyRhythmConcurrencyMigrated !== true) {
        writeJsonFileSync(this.paths.configFile, {
          ...rawConfig,
          maxConcurrentRhythms: DEFAULT_APP_CONFIG.maxConcurrentRhythms,
          legacyRhythmConcurrencyMigrated: true,
          schemaVersion: 1,
        });
      } else if (rawConfig.maxConcurrentRhythms !== undefined && rawConfig.maxConcurrentRhythms !== 1 && rawConfig.legacyRhythmConcurrencyMigrated !== true) {
        // A non-1 config predates the flag: mark it migrated so a later deliberate 1 sticks.
        writeJsonFileSync(this.paths.configFile, { ...rawConfig, legacyRhythmConcurrencyMigrated: true, schemaVersion: 1 });
      }
    });
    ensureJsonFileSync(this.paths.partnersFile, DEFAULT_PARTNERS);
    // Existing profiles own their prompt path, including installations where jinn.md belongs to a worker.
    const mainPrompt = this.getPartner("boss")?.promptFile;
    if (mainPrompt === DEFAULT_MAIN_PROMPT_FILE || mainPrompt === "partners/boss.md" || mainPrompt === "boss.md") {
      const path = partnerPromptPath(this.paths.homeDir, mainPrompt);
      if (!existsSync(path)) writeTextFileAtomic(path, DEFAULT_BOSS_PROMPT);
      upgradeDefaultText(path, LEGACY_DEFAULT_BOSS_PROMPTS, DEFAULT_BOSS_PROMPT);
    }
    for (const [relPath, body] of Object.entries(DEFAULT_WORKER_PROMPTS)) {
      const absPath = join(this.paths.homeDir, relPath);
      if (!existsSync(absPath)) {
        writeTextFileAtomic(absPath, body);
      }
    }
    if (!existsSync(this.paths.mainMemoryFile)) {
      writeTextFileAtomic(this.paths.mainMemoryFile, DEFAULT_MEMORY_MD);
    }
    // Defaults shipped in earlier versions (pre-token or older workspace wording) move cleanly to
    // the current default; an edited file is the person's own and stays exactly as written.
    for (const [relPath, body] of Object.entries(DEFAULT_WORKER_PROMPTS)) {
      const legacy = LEGACY_DEFAULT_WORKER_PROMPTS[relPath];
      if (legacy) upgradeDefaultText(join(this.paths.homeDir, relPath), legacy, body);
    }
    upgradeDefaultText(this.paths.mainMemoryFile, LEGACY_DEFAULT_MEMORY_MD, DEFAULT_MEMORY_MD);
    if (!existsSync(this.paths.piSettingsFile)) {
      const initialPi: PiSettingsFile = {
        packages: [...builtinPackagePaths],
        extensions: [],
        disabledPackages: [],
        mcpServers: {},
      };
      writeJsonFileSync(this.paths.piSettingsFile, initialPi);
    } else if (builtinPackagePaths.length > 0) {
      const current = this.readPiSettings();
      // Replace stale worktree / previous-release built-in paths matching the same package basename
      // instead of stacking duplicate copies across launches.
      const builtinBasenames = new Set(builtinPackagePaths.map((p) => basename(p)));
      const nonBuiltin = current.packages.filter((p) => !builtinBasenames.has(basename(p)));
      const nextPackages = [...builtinPackagePaths, ...nonBuiltin];
      const changed =
        nextPackages.length !== current.packages.length ||
        nextPackages.some((pkg, idx) => current.packages[idx] !== pkg);
      if (changed) {
        this.writePiSettings({
          ...current,
          packages: nextPackages,
        });
      }
    }
  }

  getConfig(): AppConfig {
    const raw = readJsonFileSyncOrDefault<Partial<AppConfig>>(this.paths.configFile, {});
    return {
      ...DEFAULT_APP_CONFIG,
      ...raw,
      schemaVersion: 1,
    };
  }

  updateConfig(patch: Partial<AppConfig>): AppConfig {
    return withFileLockSync(this.paths.configFile, () => {
      const next: AppConfig = {
        ...this.getConfig(),
        ...patch,
        schemaVersion: 1,
      };
      writeJsonFileSync(this.paths.configFile, next);
      return next;
    });
  }

  autoStartLightAppIds(): readonly string[] {
    const ids = this.getConfig().autoStartLightAppIds;
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,48}$/u.test(id)))] : [];
  }

  setLightAppAutoStart(id: string, enabled: boolean): void {
    const ids = this.autoStartLightAppIds().filter(value => value !== id);
    this.updateConfig({autoStartLightAppIds: enabled ? [...ids, id] : ids});
  }

  listPartners(): readonly PartnerConfig[] {
    return this.storedPartners().map(({ capabilitySources: _private, ...partner }) => partner);
  }

  private storedPartners(): readonly StoredPartner[] {
    // A file that cannot be read comes back as the boss alone: the default workers point at real CLIs on this
    // machine, and must not reappear because a file was damaged.
    return readJsonFileSyncOrDefault<readonly PartnerConfig[]>(
      this.paths.partnersFile,
      DEFAULT_PARTNERS.filter((partner) => partner.role === "boss"),
      assertPartnerList,
    );
  }

  getPartner(partnerId: string): PartnerConfig | null {
    return this.listPartners().find((p) => p.id === partnerId) ?? null;
  }

  readPartnerPrompt(partner: PartnerConfig): string {
    const absPath = partnerPromptPath(this.paths.homeDir, partner.promptFile);
    return existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
  }

  /**
   * Creates a partner, or changes only the fields given for an existing one (see `PartnerUpsert`).
   * `promptMarkdown` left out leaves the prompt file as it is.
   */
  upsertPartner(upsert: PartnerUpsert, promptMarkdown?: string): PartnerConfig {
    return withFileLockSync(this.paths.partnersFile, () => {
      this.recoverPartnerUpsert();
      const current = [...this.storedPartners()];
      const previous = current.find(p => p.id === upsert.id);
      const { capabilitySources: _ignored, ...saved } = mergePartner(previous ?? null, upsert) as StoredPartner;
      const addedTools = saved.allowedTools?.filter(name => !previous?.allowedTools?.includes(name)) ?? [];
      const addedSkills = (saved.defaultSkills ?? []).filter(name => !previous?.defaultSkills?.includes(name));
      const sources = addedTools.length || addedSkills.length
        ? this.resolvePartnerSources?.({ ...saved, allowedTools: addedTools, defaultSkills: addedSkills }) ?? {}
        : {};
      const retained = Object.entries(previous?.capabilitySources ?? {}).filter(([key]) =>
        key.startsWith("skill:") ? saved.defaultSkills?.includes(key.slice(6))
        : saved.allowedTools?.includes(key.split(":")[0] ?? ""));
      // An unrelated edit cannot silently rebind an existing grant to a new provider.
      const stored = { ...saved, capabilitySources: { ...sources, ...Object.fromEntries(retained) } };
      const index = current.findIndex((p) => p.id === saved.id);
      if (index >= 0) {
        current[index] = stored;
      } else {
        current.push(stored);
      }
      const promptPath = promptMarkdown === undefined ? null : partnerPromptPath(this.paths.homeDir, saved.promptFile);
      const journalPath = `${this.paths.partnersFile}.upsert-recovery.json`;
      if (promptPath && promptMarkdown !== undefined) {
        const journal = {
          previousPartners: readFileSync(this.paths.partnersFile, "utf8"),
          promptFile: saved.promptFile,
          promptExisted: existsSync(promptPath),
          previousPrompt: existsSync(promptPath) ? readFileSync(promptPath, "utf8") : null,
        };
        writeJsonFileSync(journalPath, journal);
        try {
          writeTextFileAtomic(promptPath, promptMarkdown);
          writeJsonFileSync(this.paths.partnersFile, current);
          rmSync(journalPath, { force: true });
        } catch (error) {
          this.recoverPartnerUpsert();
          throw error;
        }
      } else {
        writeJsonFileSync(this.paths.partnersFile, current);
      }
      return saved;
    });
  }

  private recoverPartnerUpsert(): void {
    const journalPath = `${this.paths.partnersFile}.upsert-recovery.json`;
    if (!existsSync(journalPath)) return;
    const journal: unknown = JSON.parse(readFileSync(journalPath, "utf8"));
    if (!journal || typeof journal !== "object" || Array.isArray(journal)) {
      throw new Error("伙伴配置更新恢复记录损坏；伙伴配置和人设文件尚未继续写入。");
    }
    const record = journal as Record<string, unknown>;
    if (typeof record.previousPartners !== "string" || typeof record.promptFile !== "string" || typeof record.promptExisted !== "boolean" ||
      (record.promptExisted ? typeof record.previousPrompt !== "string" : record.previousPrompt !== null)) {
      throw new Error("伙伴配置更新恢复记录格式无效；伙伴配置和人设文件尚未继续写入。");
    }
    let previousPartners: unknown;
    try {
      previousPartners = JSON.parse(record.previousPartners) as unknown;
      assertPartnerList(previousPartners);
    } catch {
      throw new Error("伙伴配置更新恢复记录内的伙伴列表无效；原配置和人设文件尚未写入。");
    }
    const promptPath = partnerPromptPath(this.paths.homeDir, record.promptFile);
    writeTextFileAtomic(this.paths.partnersFile, record.previousPartners);
    if (record.promptExisted && typeof record.previousPrompt === "string") writeTextFileAtomic(promptPath, record.previousPrompt);
    else rmSync(promptPath, { force: true });
    rmSync(journalPath, { force: true });
  }

  deletePartner(partnerId: string): boolean {
    if (partnerId === "boss") {
      throw new Error("不能删除主 Agent。");
    }
    return withFileLockSync(this.paths.partnersFile, () => {
      this.recoverPartnerUpsert();
      const existing = this.storedPartners();
      const target = existing.find((p) => p.id === partnerId);
      if (!target) return false;
      const filtered = existing.filter((p) => p.id !== partnerId);
      writeJsonFileSync(this.paths.partnersFile, filtered);
      try {
        const promptPath = partnerPromptPath(this.paths.homeDir, target.promptFile);
        if (existsSync(promptPath)) rmSync(promptPath, { force: true });
      } catch {
        // Keep deletion resilient if prompt file was already removed.
      }
      return true;
    });
  }

  /**
   * Where a topic note lives. Never a path built from what the caller wrote: a note is found by its
   * slug, or by a file name already in the directory that matches the topic exactly — so `../MEMORY`
   * and the like name nothing, and no note call can reach outside `~/.jinn/memory`.
   */
  private noteFile(topic: string): string {
    const wanted = topic.trim();
    // A name that opens with a dot is how the system's own files are kept out of the notes. It is
    // refused before the exact-name lookup, which would otherwise find one.
    if (wanted.startsWith(".")) {
      throw new Error(
        `主题笔记的名称不能以「.」开头：「${wanted.slice(0, 40)}」指向的是系统文件，不在笔记范围内。没有读写任何文件；请换一个名称。`,
      );
    }
    const existing = existsSync(this.paths.memoryDir) ? new Set(readdirSync(this.paths.memoryDir)) : new Set<string>();
    if (existing.has(`${wanted}.md`)) return join(this.paths.memoryDir, `${wanted}.md`);
    return join(this.paths.memoryDir, `${sanitizeSlug(wanted)}.md`);
  }

  topicNames(): string[] {
    if (!existsSync(this.paths.memoryDir)) return [];
    return readdirSync(this.paths.memoryDir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("."))
      .map(entry => entry.name.slice(0, -3));
  }

  readTopicReference(topic: string): string | null {
    if (!this.topicNames().includes(topic)) return null;
    return readFileSync(join(this.paths.memoryDir, topic + ".md"), "utf8");
  }

  listTopicNotes(): readonly {
    readonly topic: string;
    readonly path: string;
    readonly updatedAt: string;
    readonly preview: string;
  }[] {
    if (!existsSync(this.paths.memoryDir)) return [];
    const entries: {
      readonly topic: string;
      readonly path: string;
      readonly updatedAt: string;
      readonly preview: string;
    }[] = [];
    for (const topic of this.topicNames()) {
      const filePath = join(this.paths.memoryDir, topic + ".md");
      const stat = statSync(filePath);
      const raw = readFileSync(filePath, "utf8").trim();
      entries.push({
        topic,
        path: filePath,
        updatedAt: stat.mtime.toISOString(),
        preview: raw.slice(0, 160),
      });
    }
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  readTopicNote(topic: string): string | null {
    const filePath = this.noteFile(topic);
    return existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
  }

  writeTopicNote(topic: string, content: string): string {
    const filePath = this.noteFile(topic);
    writeTextFileAtomic(filePath, content);
    return filePath;
  }

  deleteTopicNote(topic: string): boolean {
    const filePath = this.noteFile(topic);
    if (!existsSync(filePath)) return false;
    rmSync(filePath, { force: true });
    return true;
  }

  private skillPolicy(): SkillFilePolicy {
    return skillFilePolicy(this.paths.homeDir, this.paths.skillsDir);
  }

  isUserOwnedSkillPath(filePath: string): boolean {
    let root = resolve(this.paths.skillsDir);
    const target = resolve(filePath);
    try {
      root = realpathSync(root);
    } catch {
      return false;
    }
    const effective = resolveNativeRealpathWithTail(target);
    const rel = relative(root, effective);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  /**
   * Reads a discovered skill entry file. `allowedRoots` is the set of skill roots the caller has
   * actually discovered (personal skills plus enabled packages / other-tool directories); without it
   * only Jinn's own skills directory is trusted. Arbitrary `.../SKILL.md` paths are refused.
   */
  readSkillFile(
    filePath: string,
    options: { readonly allowedRoots?: readonly string[] } = {},
  ): { readonly content: string; readonly editable: boolean; readonly revision: string } {
    const abs = resolve(filePath);
    const allowedRoots = options.allowedRoots ?? [this.paths.skillsDir];
    const doc = readSkillDocument(abs, allowedRoots, true);
    return { content: doc.content, editable: this.isUserOwnedSkillPath(abs), revision: doc.revision };
  }

  updateSkillFile(
    filePath: string,
    content: string,
    options: { readonly revision?: string | null } = {},
  ): string {
    return updatePersonalSkill(this.skillPolicy(), filePath, content, options);
  }

  trashSkill(filePath: string): { readonly trashed: boolean; readonly trashPath: string | null; readonly originalPath: string } {
    return trashPersonalSkill(this.skillPolicy(), filePath);
  }

  deleteSkillFile(filePath: string): boolean {
    return this.trashSkill(filePath).trashed;
  }

  restoreTrashedSkill(trashPath: string): string {
    return restoreTrashedSkill(this.skillPolicy(), trashPath);
  }

  skillDeleteImpact(filePath: string): SkillDeleteImpact {
    return personalSkillImpact(this.skillPolicy(), filePath);
  }

  skillResourceTree(baseDir: string): ReturnType<typeof skillTree> {
    return skillTree(baseDir);
  }

  readSkillResource(baseDir: string, relativePath: string): SkillResourcePreview {
    return readSkillResourceFile(baseDir, relativePath);
  }

  saveSkill(name: string, content: string, options: { readonly allowExisting?: false } = {}): string {
    if (options.allowExisting) {
      throw new Error("创建与更新是不同操作；更新已有技能请使用 updateSkill。");
    }
    return createPersonalSkill(this.skillPolicy(), name, content);
  }

  readPiSettings(): PiSettingsFile {
    const raw = readJsonFileSyncOrDefault<Partial<PiSettingsFile>>(this.paths.piSettingsFile, {});
    return {
      packages: Array.isArray(raw.packages) ? raw.packages : [],
      extensions: Array.isArray(raw.extensions) ? raw.extensions : [],
      disabledPackages: Array.isArray(raw.disabledPackages) ? raw.disabledPackages : [],
      mcpServers: raw.mcpServers && typeof raw.mcpServers === "object" ? raw.mcpServers : {},
      includeGlobalSkills: raw.includeGlobalSkills === true,
    };
  }

  writePiSettings(settings: PiSettingsFile): PiSettingsFile {
    writeJsonFileSync(this.paths.piSettingsFile, settings);
    return settings;
  }
}

/** Moves a default file that is still byte-for-byte an older default to the new wording. */
function upgradeDefaultText(filePath: string, legacy: string | readonly string[], next: string): void {
  try {
    if (!existsSync(filePath)) return;
    const current = readFileSync(filePath, "utf8");
    const matches = typeof legacy === "string" ? current === legacy : legacy.includes(current);
    if (matches) {
      writeTextFileAtomic(filePath, next);
    }
  } catch {
    // An unreadable prompt is left alone; the file's owner can still edit it.
  }
}
