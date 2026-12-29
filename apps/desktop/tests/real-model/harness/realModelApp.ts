import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { AppConfig, ApprovalRecord, ModelSelection, RunTelemetryRecord, ThreadRecord } from "@shared/domain";
import type { ChatStreamEvent } from "@shared/chatStream";
import type { ThreadContextSummaryView } from "@shared/contextSummary";
import type { ModelInput, ModelRef, ProviderDetail, ProviderInput, ProviderListItem, ProviderTestResult } from "@shared/providers";
import type { ResourceRef } from "@shared/resourceRefs";
import type { ResourceView } from "@shared/resourceIpc";
import { finish, launchApp, makeDirs, type AppDirs, type LaunchedApp } from "../../acceptance/harness/launchApp";

/**
 * Real-model autonomous acceptance, on the real app.
 *
 * The same isolated launch every acceptance file uses — another user-data directory, another
 * `~/.jinn` and HOME, a mock keychain, none of the keys in the developer's shell — with two things
 * added. The model is the person's own (the one their Jinn is set to), reached with a key given to
 * the run on purpose (`JINN_REAL_MODEL_API_KEY` / `JINN_REAL_MODEL_KEY_FILE`): never read from their
 * vault, never through the signed development host, which always lands on their real profile. And
 * nothing is scripted: a scenario states a need in words, waits for the turn, and reads what the
 * system made of it — what the model was asked at each step, what it called, what came back, what
 * was stored.
 */

const appDir = resolve(import.meta.dirname, "../../..");

/** The person's own Jinn: read for the model in use and for how its agent is configured. Never written. */
function liveJinnHome(): string {
  return process.env.JINN_LIVE_HOME?.trim() || join(homedir(), ".jinn");
}

function liveUserDataDir(): string {
  const override = process.env.JINN_LIVE_USER_DATA_DIR?.trim();
  if (override) return override;
  if (process.platform !== "darwin") throw new Error("The real-model suite reads the model configuration from the macOS profile.");
  return join(homedir(), "Library", "Application Support", "@jinn", "desktop");
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * The key the run uses, or null when none was given. A run without one is reported as not run;
 * it never passes, and it never borrows a key from anywhere else.
 */
export function realModelKey(): string | null {
  const direct = process.env.JINN_REAL_MODEL_API_KEY?.trim();
  if (direct) return direct;
  const file = process.env.JINN_REAL_MODEL_KEY_FILE?.trim();
  if (file && existsSync(file)) return readFileSync(file, "utf8").trim() || null;
  return null;
}

export interface LiveModelConfig {
  readonly activeModel: ModelSelection;
  readonly modelPolicy: AppConfig["modelPolicy"];
  /** What the service said its models are, the last time Jinn asked: the run is offered the same list. */
  readonly catalogEntry: unknown;
  /** A provider the person defined themselves (not one Jinn ships), with the model in use, when the model belongs to one. */
  readonly customProvider: { readonly provider: ProviderInput; readonly model: ModelInput } | null;
}

/** The model the person's Jinn is set to, and how it was offered to them. */
export function readLiveModelConfig(): LiveModelConfig {
  const configPath = join(liveJinnHome(), "config.json");
  if (!existsSync(configPath)) throw new Error(`Jinn has no configuration at ${configPath}; choose a model in Jinn first.`);
  const config = readJson(configPath) as Partial<AppConfig>;
  const activeModel = config.activeModel;
  if (!activeModel?.provider || !activeModel?.modelId) throw new Error(`No model is chosen in ${configPath}.`);
  const userData = liveUserDataDir();
  const catalogPath = join(userData, "provider-model-catalog.json");
  const catalog = existsSync(catalogPath) ? (readJson(catalogPath) as { providers?: Record<string, unknown> }) : null;
  const providersPath = join(userData, "providers.json");
  const providers = existsSync(providersPath) ? ((readJson(providersPath) as { providers?: readonly unknown[] }).providers ?? []) : [];
  const customProvider = providers
    .map((item) => item as Partial<ProviderInput> & { readonly models?: readonly Partial<ModelInput>[] })
    .find((item) => item.id === activeModel.provider);
  const customModel = customProvider?.models?.find((model) => model.id === activeModel.modelId) ?? { id: activeModel.modelId };
  return {
    activeModel,
    modelPolicy: config.modelPolicy,
    catalogEntry: catalog?.providers?.[activeModel.provider] ?? null,
    customProvider:
      customProvider?.api && customProvider.name
        ? {
            provider: {
              id: activeModel.provider,
              name: customProvider.name,
              api: customProvider.api,
              ...(customProvider.baseUrl ? { baseUrl: customProvider.baseUrl } : {}),
              ...(customProvider.authMode ? { authMode: customProvider.authMode } : {}),
            },
            model: {
              id: activeModel.modelId,
              ...(customModel.name ? { name: customModel.name } : {}),
              ...(customModel.reasoning !== undefined ? { reasoning: customModel.reasoning } : {}),
              ...(customModel.input ? { input: customModel.input } : {}),
              ...(customModel.contextWindow ? { contextWindow: customModel.contextWindow } : {}),
              ...(customModel.maxTokens ? { maxTokens: customModel.maxTokens } : {}),
              ...(customModel.cost ? { cost: customModel.cost } : {}),
            },
          }
        : null,
  };
}

export interface RealModelDirs extends AppDirs {
  /** `<home>/JinnWorkspace`: a mirrored knowledge root keeps its own name under it, as on the person's machine. */
  readonly workspaceHome: string;
  /** The directories of the run the agent may write to. */
  readonly writableRoots: readonly string[];
  /** The run's knowledge roots, in the order they were mirrored. */
  readonly knowledgeRoots: readonly string[];
}

export interface ProfileOptions {
  /** Names the evidence directory of the run. */
  readonly label: string;
  /** Directories of the run the agent may write to, as the person authorized them. */
  readonly writableRoots?: readonly (string | ((dirs: RealModelDirs) => string))[];
  /**
   * Carry over how the person's own Jinn tells its agent to behave and what it knows: the
   * personas, the skills, the long-term memory, the loaded packages. Never a credential, and never
   * an MCP server (those sign in from the vault). Off for a scenario about what a new install offers.
   */
  readonly mirrorAgentConfiguration?: boolean;
  /**
   * Knowledge roots of the person's machine, copied whole into the run so the agent meets the same
   * body of knowledge. `prepare` sees each copy before the app opens it — to take out what a
   * scenario is about seeing created, and to put in what the scenario needs.
   */
  readonly knowledge?: {
    readonly liveRoots: readonly string[];
    readonly emptyLibrary?: boolean;
    readonly prepare?: (isolatedRoots: readonly string[], dirs: RealModelDirs) => void;
  };
}

/** Backups of earlier edits and the Finder's own notes are not part of what a profile knows. */
function notBackupFile(path: string): boolean {
  return !/(?:^|\/)\.DS_Store$|\.bak(?:-|$)/u.test(path);
}

function copyIfPresent(from: string, to: string): boolean {
  if (!existsSync(from)) return false;
  mkdirSync(resolve(to, ".."), { recursive: true });
  cpSync(from, to, { recursive: true, filter: notBackupFile });
  return true;
}

function mirrorAgentConfiguration(liveHome: string, jinnHome: string): readonly string[] {
  const mirrored: string[] = [];
  for (const name of ["partners.json", "skills", "MEMORY.md", "memory"] as const) {
    if (copyIfPresent(join(liveHome, name), join(jinnHome, name))) mirrored.push(name);
  }
  // Personas alone: a partner's own directory can hold the state of its last run.
  const livePartners = join(liveHome, "partners");
  if (existsSync(livePartners)) {
    let copied = false;
    for (const entry of readdirSync(livePartners, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) copied = copyIfPresent(join(livePartners, entry.name), join(jinnHome, "partners", entry.name)) || copied;
    }
    if (copied) mirrored.push("partners/*.md");
  }
  if (copyIfPresent(join(liveHome, "pi", "settings.json"), join(jinnHome, "pi", "settings.json"))) mirrored.push("pi/settings.json");
  return mirrored;
}

/**
 * Writes the profile before the app first opens it: the model the person uses, with the list of
 * models they were offered, and a permission policy that is theirs in what it lets the agent do
 * unasked but confined in what it may write — a real model running with nobody watching does not
 * get the whole disk. Outward, irreversible actions come to an approval either way.
 */
function writeProfile(dirs: RealModelDirs, live: LiveModelConfig, knowledgeRoots: readonly string[]): void {
  mkdirSync(dirs.userData, { recursive: true });
  mkdirSync(dirs.jinnHome, { recursive: true });
  if (live.catalogEntry) {
    writeFileSync(
      join(dirs.userData, "provider-model-catalog.json"),
      JSON.stringify({ schemaVersion: 1, providers: { [live.activeModel.provider]: live.catalogEntry } }, null, 2),
      "utf8",
    );
  }
  writeFileSync(
    join(dirs.userData, "enabled-models.json"),
    JSON.stringify({ models: [{ providerId: live.activeModel.provider, modelId: live.activeModel.modelId }], customSeeded: true }, null, 2),
    "utf8",
  );
  // What the app does not find here it fills with its own defaults.
  const config: Partial<AppConfig> = {
    activeModel: live.activeModel,
    modelPolicy: live.modelPolicy,
    knowledgeRoots: [...knowledgeRoots],
    // Nothing fires on a schedule or at login in a run: only what a scenario asks for happens.
    rhythmsEnabled: false,
    openAtLogin: false,
    defaultWorkspacePath: null,
    debugContextInspector: true,
  };
  writeFileSync(join(dirs.jinnHome, "config.json"), JSON.stringify(config, null, 2), "utf8");
  // A temporary directory is a link to a private one, and the policy compares real paths.
  const roots = dirs.writableRoots.map((root) => {
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    return resolve(root);
  });
  writeFileSync(
    join(dirs.jinnHome, "permissions.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        mode: "skip",
        fileWriteAccess: { mode: "directories", roots },
        allowSites: [],
        allowTools: [],
        allowCapabilities: [],
        ask: [],
        deny: [],
      },
      null,
      2,
    ),
    "utf8",
  );
}

export interface TurnOptions {
  readonly threadId: string;
  /** The need, in the person's words: nothing about which tool to use or in what order. */
  readonly prompt: string;
  /** Names the evidence files of this turn. */
  readonly label: string;
  /** Files sent along with the message, the way the composer attaches them. */
  readonly files?: readonly { readonly fileName: string; readonly mimeType: string; readonly content: Buffer }[];
  readonly timeoutMs?: number;
  /** What to answer an approval with. Outward, irreversible actions ask; a run without a policy refuses them. */
  readonly onApproval?: (approval: ApprovalRecord) => "approve" | "reject";
}

/** One request the run made to the model, and what came back. */
export interface ModelStep {
  readonly at: string;
  /** Seconds after the turn's first request. */
  readonly afterSeconds: number;
  /** Seconds the model took to answer this request. */
  readonly seconds: number;
  readonly stopReason: string | null;
  readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly reasoning: number };
  readonly thinkingChars: number;
  readonly text: string;
  readonly toolCalls: readonly { readonly id: string; readonly name: string; readonly arguments: unknown }[];
}

export interface TurnEvidence {
  readonly label: string;
  readonly threadId: string;
  readonly prompt: string;
  /** `completed` / `failed` / `aborted` as the app reported it, or `timeout` when the run stopped the turn. */
  readonly status: string;
  readonly error: string | null;
  readonly durationMs: number;
  readonly finalReply: string;
  readonly modelSteps: readonly ModelStep[];
  readonly toolCalls: readonly { readonly id: string; readonly name: string; readonly arguments: unknown; readonly step: number }[];
  /** Whole when it failed, the first 600 characters when it did not. */
  readonly toolResults: readonly { readonly id: string; readonly name: string; readonly isError: boolean; readonly text: string; readonly chars: number }[];
  readonly toolCounts: Readonly<Record<string, number>>;
  readonly toolErrorCount: number;
  readonly approvalsRequested: readonly { readonly toolName: string; readonly summary: string; readonly destructive: boolean; readonly decision: "approve" | "reject" }[];
  readonly usage: {
    readonly startContextTokens: number;
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    /** Cache reads as a share of everything the model read (input + cache read). */
    readonly cacheHitRatePct: number;
  };
  /** Each request as the app's own inspector saw it: the prompt's sources, the tools offered, how they were chosen. */
  readonly contextHistory: NonNullable<ThreadContextSummaryView["history"]>;
  readonly telemetry: readonly RunTelemetryRecord[];
  readonly events: readonly ChatStreamEvent[];
  readonly evidencePath: string;
}

export interface RealModelApp {
  readonly app: LaunchedApp;
  readonly dirs: RealModelDirs;
  readonly model: ModelSelection;
  /** Asked before any scenario starts: `ok` false means the run would be testing nothing. */
  readonly providerTest: ProviderTestResult;
  bridge<T>(call: string): Promise<T>;
  /** A conversation of the person's own agent, not bound to a project. */
  createThread(input?: { readonly title?: string }): Promise<ThreadRecord>;
  runTurn(options: TurnOptions): Promise<TurnEvidence>;
  /** Whether each reference leads somewhere, read through the app's own resolver. */
  resolveRefs(refs: readonly ResourceRef[]): Promise<readonly { readonly ref: string; readonly resolved: boolean }[]>;
  close(): Promise<void>;
}

function countLines(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line.trim().length > 0).length : 0;
}

function sessionOf(path: string, fromLine: number): Pick<TurnEvidence, "modelSteps" | "toolResults" | "finalReply"> {
  if (!existsSync(path)) return { modelSteps: [], toolResults: [], finalReply: "" };
  const entries = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .slice(fromLine)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  const first = entries.find((entry) => entry.type === "message");
  const started = Number(new Date((first?.timestamp as string | undefined) ?? Date.now()));
  let previousAt = started;
  const names = new Map<string, string>();
  const modelSteps: ModelStep[] = [];
  const toolResults: TurnEvidence["toolResults"][number][] = [];
  let finalReply = "";
  for (const entry of entries) {
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const message = entry.message as Record<string, unknown>;
    const at = Number(new Date((entry.timestamp as string | undefined) ?? Date.now()));
    const seconds = Math.round((at - previousAt) / 100) / 10;
    if (message.role === "assistant") {
      const usage = (message.usage ?? {}) as Record<string, number>;
      let thinkingChars = 0;
      let text = "";
      const toolCalls: ModelStep["toolCalls"][number][] = [];
      for (const block of Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : []) {
        if (block.type === "thinking") thinkingChars += String(block.thinking ?? "").length;
        else if (block.type === "text") text += String(block.text ?? "");
        else if (block.type === "toolCall") {
          const id = String(block.id ?? `call-${toolCalls.length}`);
          const name = String(block.name ?? "unknown");
          names.set(id, name);
          toolCalls.push({ id, name, arguments: block.arguments ?? {} });
        }
      }
      if (text.trim()) finalReply = text.trim();
      modelSteps.push({
        at: new Date(at).toISOString(),
        afterSeconds: Math.round((at - started) / 100) / 10,
        seconds,
        stopReason: (message.stopReason as string | undefined) ?? null,
        usage: {
          input: Number(usage.input ?? 0),
          output: Number(usage.output ?? 0),
          cacheRead: Number(usage.cacheRead ?? 0),
          cacheWrite: Number(usage.cacheWrite ?? 0),
          reasoning: Number(usage.reasoning ?? 0),
        },
        thinkingChars,
        text,
        toolCalls,
      });
      previousAt = at;
    } else if (message.role === "toolResult") {
      const id = String(message.toolCallId ?? "");
      const content = message.content;
      const text = Array.isArray(content)
        ? content.map((part) => (part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "") : "")).join("\n")
        : typeof content === "string"
          ? content
          : "";
      const isError = message.isError === true;
      toolResults.push({ id, name: names.get(id) ?? "unknown", isError, text: isError ? text : text.slice(0, 600), chars: text.length });
      previousAt = at;
    }
  }
  return { modelSteps, toolResults, finalReply };
}

/** Waits for the turn to settle, answering what it asks along the way. */
async function waitForTurn(
  app: LaunchedApp,
  threadId: string,
  fromEvent: number,
  timeoutMs: number,
  onApproval: TurnOptions["onApproval"],
): Promise<Pick<TurnEvidence, "status" | "error" | "events" | "approvalsRequested">> {
  const deadline = Date.now() + timeoutMs;
  const answered = new Set<string>();
  const approvalsRequested: TurnEvidence["approvalsRequested"][number][] = [];
  for (;;) {
    const events = await app.window.page.evaluate<ChatStreamEvent[]>(`window.__realModelEvents.slice(${fromEvent})`);
    const end = events.find((event) => event.type === "turn_end" && event.threadId === threadId);
    if (end && end.type === "turn_end") return { status: end.status, error: end.error ?? null, events, approvalsRequested };
    const pending = await app.bridge<ApprovalRecord[]>("approvals.listPending()").catch(() => []);
    for (const approval of pending) {
      if (approval.threadId !== threadId || answered.has(approval.id)) continue;
      answered.add(approval.id);
      const decision = onApproval ? onApproval(approval) : "reject";
      approvalsRequested.push({ toolName: approval.toolName, summary: approval.actionSummary, destructive: approval.destructive === true, decision });
      await app
        .bridge(`approvals.resolve(${JSON.stringify(approval.id)}, ${JSON.stringify(decision === "approve" ? "approved" : "denied")}, "真实模型验收：按场景的审批策略")`)
        .catch(() => undefined);
    }
    if (Date.now() >= deadline) {
      await app.bridge(`chat.stop(${JSON.stringify(threadId)})`).catch(() => undefined);
      return { status: "timeout", error: `The turn did not settle within ${timeoutMs} ms and was stopped.`, events, approvalsRequested };
    }
    await sleep(400);
  }
}

/**
 * The commit this run judged and the working-tree changes it carried (plan P0-1, condition
 * record): results name their code, and parallel work in the tree is visible in the evidence
 * instead of silently attributed to the scenario.
 */
function gitSnapshot(): { readonly head: string; readonly dirty: readonly string[] } {
  const run = (args: readonly string[]): string => execFileSync("git", args, { cwd: appDir, encoding: "utf8" }).trim();
  return { head: run(["rev-parse", "HEAD"]), dirty: run(["status", "--porcelain"]).split("\n").filter(Boolean) };
}

export async function launchRealModelApp(options: ProfileOptions): Promise<RealModelApp> {
  if (!realModelKey()) throw new Error("No model key was given to the run: set JINN_REAL_MODEL_API_KEY or JINN_REAL_MODEL_KEY_FILE.");
  const live = readLiveModelConfig();
  const runDir = join(appDir, "artifacts", "real-model", `${new Date().toISOString().replace(/[:.]/g, "-")}-${options.label}`);
  const dirs = makeDirs(runDir) as RealModelDirs;
  const base: RealModelDirs = {
    ...dirs,
    workspaceHome: join(dirs.home, "JinnWorkspace"),
    writableRoots: [],
    knowledgeRoots: [],
  };
  mkdirSync(base.workspaceHome, { recursive: true });
  const mirrored = options.mirrorAgentConfiguration === false ? [] : mirrorAgentConfiguration(liveJinnHome(), base.jinnHome);
  const knowledgeRoots = (options.knowledge?.liveRoots ?? []).map((liveRoot) => {
    const isolated = join(base.workspaceHome, basename(resolve(liveRoot)));
    if (!existsSync(liveRoot)) throw new Error(`No knowledge root to mirror at ${liveRoot}.`);
    cpSync(liveRoot, isolated, { recursive: true, filter: notBackupFile });
    return resolve(isolated);
  });
  if (options.knowledge?.emptyLibrary) {
    const library = join(base.workspaceHome, "knowledge");
    mkdirSync(library);
    knowledgeRoots.push(library);
  }
  const withRoots: RealModelDirs = { ...base, knowledgeRoots };
  const realDirs: RealModelDirs = {
    ...withRoots,
    writableRoots: (options.writableRoots ?? []).map((root) => (typeof root === "function" ? root(withRoots) : root)),
  };
  options.knowledge?.prepare?.(knowledgeRoots, realDirs);
  writeProfile(realDirs, live, knowledgeRoots);

  const app = await launchApp({ dirs: realDirs, env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
  const bridge = async <T>(call: string): Promise<T> => app.bridge<T>(call);
  try {
    // The app's own way in: the key goes to the vault of this profile and is asked for from there.
    const providerId = live.activeModel.provider;
    if (!(await bridge<ProviderListItem[]>("providers.list()")).some((provider) => provider.id === providerId)) {
      if (!live.customProvider) throw new Error(`The model's provider “${providerId}” is neither built into Jinn nor defined in the profile: nothing to run against.`);
      await bridge(`providers.create(${JSON.stringify(live.customProvider.provider)})`);
      await bridge(`providers.addModel(${JSON.stringify(providerId)}, ${JSON.stringify(live.customProvider.model)})`);
    }
    await bridge(`providers.setKey(${JSON.stringify(providerId)}, ${JSON.stringify(realModelKey())})`);
    await bridge(`providers.enableModel(${JSON.stringify({ providerId, modelId: live.activeModel.modelId })})`);
    await bridge(`settings.updateConfig(${JSON.stringify({ activeModel: live.activeModel, modelPolicy: live.modelPolicy })})`);
    // Said before anything runs, not in the middle of a scenario: the model is offered, and it is the one chosen.
    const detail = await bridge<ProviderDetail>(`providers.detail(${JSON.stringify(providerId)})`);
    const offered = detail.models.some((model) => model.id === live.activeModel.modelId);
    const chosen = (await bridge<ModelRef[]>("providers.listEnabled()")).some(
      (ref) => ref.providerId === providerId && ref.modelId === live.activeModel.modelId,
    );
    if (!offered || !chosen) {
      throw new Error(`“${providerId}/${live.activeModel.modelId}” is not offered to the run (offered: ${offered}, enabled: ${chosen}); models it has: ${detail.models.map((model) => model.id).join(", ") || "none"}.`);
    }
    await observeRealTurns(app);
    const providerTest = await bridge<ProviderTestResult>(`providers.test(${JSON.stringify(providerId)})`);
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify(
        {
          label: options.label,
          model: live.activeModel,
          modelPolicy: live.modelPolicy,
          mirrored,
          knowledgeRoots,
          writableRoots: realDirs.writableRoots,
          providerTest,
          git: gitSnapshot(),
        },
        null,
        2,
      ),
      "utf8",
    );
    if (!providerTest.ok) throw new Error(`The model did not answer a test request: ${providerTest.message}`);
    return {
      app,
      dirs: realDirs,
      model: live.activeModel,
      providerTest,
      bridge,
      async createThread(input = {}) {
        return bridge<ThreadRecord>(`chat.createThread(${JSON.stringify({ partnerId: "boss", workspacePath: null, title: input.title ?? options.label })})`);
      },
      runTurn: (turn) => runTurn(app, realDirs, turn),
      async resolveRefs(refs) {
        const views = await bridge<ResourceView[]>(
          `resources.resolve(${JSON.stringify(refs.map((ref) => `${ref.kind}:${ref.target}`))}, {})`,
        );
        return refs.map(
          (ref, index) => ({ ref: `${ref.kind}:${ref.target}`, resolved: (views[index]?.missing ?? true) === false }),
        );
      },
      close: () => finish(app),
    };
  } catch (error) {
    await finish(app);
    throw error;
  }
}

export async function observeRealTurns(app: LaunchedApp): Promise<void> {
  await app.window.page.evaluate(
    "(() => { window.__realModelEvents = []; window.jinn.chat.onEvent((event) => { window.__realModelEvents.push(event); }); return true; })()",
  );
}

export async function runTurn(app: LaunchedApp, dirs: RealModelDirs, options: TurnOptions): Promise<TurnEvidence> {
  const startedAt = Date.now();
  const before = (await app.bridge<ThreadRecord[]>("chat.listThreads()")).find((item) => item.id === options.threadId);
  if (!before) throw new Error(`No conversation ${options.threadId}.`);
  const fromLine = countLines(before.piSessionPath);
  const fromEvent = await app.window.page.evaluate<number>("window.__realModelEvents.length");
  const attachments: { id: string; name: string }[] = [];
  for (const file of options.files ?? []) {
    attachments.push(await app.bridge(`chat.stageAttachment(${JSON.stringify({ fileName: file.fileName, mimeType: file.mimeType, dataBase64: file.content.toString("base64") })})`));
  }
  await app.bridge(`chat.sendMessage(${JSON.stringify({ threadId: options.threadId, text: options.prompt, attachments })})`);
  const settled = await waitForTurn(app, options.threadId, fromEvent, options.timeoutMs ?? 600_000, options.onApproval);
  const durationMs = Date.now() - startedAt;

  const sessionPath = (await app.bridge<ThreadRecord[]>("chat.listThreads()")).find((item) => item.id === options.threadId)?.piSessionPath || before.piSessionPath;
  const session = sessionOf(sessionPath, fromLine);
  if (existsSync(sessionPath)) cpSync(sessionPath, join(dirs.artifacts, `${options.label}.session.jsonl`));
  const context = await app.bridge<ThreadContextSummaryView | null>(`chat.getContextSummary(${JSON.stringify(options.threadId)})`);
  const telemetry = (
    await app.bridge<{ items: readonly RunTelemetryRecord[] }>(`settings.pageRunTelemetry({ threadId: ${JSON.stringify(options.threadId)}, limit: 20 })`)
  ).items;
  const toolCalls = session.modelSteps.flatMap((step, index) => step.toolCalls.map((call) => ({ ...call, step: index + 1 })));
  const toolCounts: Record<string, number> = {};
  for (const call of toolCalls) toolCounts[call.name] = (toolCounts[call.name] ?? 0) + 1;
  const total = (field: "input" | "output" | "cacheRead" | "cacheWrite"): number =>
    session.modelSteps.reduce((sum, step) => sum + step.usage[field], 0);
  const input = total("input");
  const cacheRead = total("cacheRead");
  const evidence: TurnEvidence = {
    label: options.label,
    threadId: options.threadId,
    prompt: options.prompt,
    status: settled.status,
    error: settled.error,
    durationMs,
    finalReply: session.finalReply,
    modelSteps: session.modelSteps,
    toolCalls,
    toolResults: session.toolResults,
    toolCounts,
    toolErrorCount: session.toolResults.filter((result) => result.isError).length,
    approvalsRequested: settled.approvalsRequested,
    usage: {
      startContextTokens: telemetry[0]?.startContextTokens ?? 0,
      input,
      output: total("output"),
      cacheRead,
      cacheWrite: total("cacheWrite"),
      cacheHitRatePct: input + cacheRead > 0 ? Math.round((1_000 * cacheRead) / (input + cacheRead)) / 10 : 0,
    },
    contextHistory: context?.history ?? [],
    telemetry,
    events: settled.events,
    evidencePath: join(dirs.artifacts, `${options.label}.json`),
  };
  writeFileSync(evidence.evidencePath, JSON.stringify(evidence, null, 2), "utf8");
  return evidence;
}

/**
 * Every reference a reply shows, in either way the interface writes one: `{{file:/path with spaces}}`
 * or a bare `asset:<id>`. Unknown text that merely has a colon is not a reference.
 */
export function refsIn(text: string, kinds: readonly string[]): ResourceRef[] {
  const found: ResourceRef[] = [];
  const add = (kind: string, target: string): void => {
    if (target && !found.some((ref) => ref.kind === kind && ref.target === target)) found.push({ kind, target } as ResourceRef);
  };
  const kindList = `(${kinds.join("|")})`;
  const rest = text.replace(new RegExp(`\\{\\{${kindList}:([^{}]+?)\\}\\}`, "gu"), (_match, kind: string, target: string) => {
    add(kind, target.trim());
    return " ";
  });
  // A bare reference ends at whitespace or at a mark of punctuation around it.
  const bare = new RegExp("(?<![\\w/-])" + kindList + ":([^\\s{}[`\"'<>|,，。；;]+)", "gu");
  for (const match of rest.matchAll(bare)) {
    add(match[1] ?? "", match[2] ?? "");
  }
  return found;
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Every file under a directory, or the one file it was given; sorted by path. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  if (!statSync(dir).isDirectory()) return [dir];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const isDirectory = entry.isSymbolicLink() ? statSync(full).isDirectory() : entry.isDirectory();
    if (isDirectory) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}
