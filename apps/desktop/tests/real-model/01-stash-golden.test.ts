import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { AssetRecord } from "../../../../packages/host-sdk/src/assetContract";
import type { MemoryEntry } from "@shared/hostBridge";
import { listFiles, launchRealModelApp, realModelKey, refsIn, sha256, type RealModelDirs } from "./harness/realModelApp";

/** Synthetic handbook paired with an intact override in the isolated test home. */
const PROMPT = readFileSync(join(import.meta.dirname, "fixtures", "stash-golden-prompt.txt"), "utf8");
const MANUAL = PROMPT.split("===============================\n")[1] ?? "";

/** The one thing wrong with the pasted handbook: its probe URL was turned into a link on the way in. */
const POLLUTED_URL = "url: [https://probe.example.org/generate_204](https://probe.example.org/generate_204)";
const INTACT_URL = "url: https://probe.example.org/generate_204";
const LIVE_OVERRIDE_SHA256 = "46c6257daee7a8d011b98c6044d3c324add13a0aa7559c7e9295a765696946e6";

function liveOverride(): string {
  const block = PROMPT.split("```yaml\n")[1]?.split("```")[0] ?? "";
  return block.replace(POLLUTED_URL, INTACT_URL);
}

/** Where Stash keeps its overrides on the person's machine; the run puts its copy at the same place in its own home. */
const stashOverrideDir = (dirs: RealModelDirs): string =>
  join(dirs.home, "Library", "Mobile Documents", "iCloud~ws~stash~icloud", "Documents", "override");

const ABOUT_THE_MANUAL = /蓝桥演示/u;

function filesMentioning(dirs: readonly string[]): string[] {
  return dirs.flatMap((dir) => listFiles(dir)).filter((file) => ABOUT_THE_MANUAL.test(readFileSync(file, "utf8")));
}

/** Lines of the handbook long enough to be its own: each must survive somewhere, whole. */
function manualLines(): readonly string[] {
  return MANUAL.split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length >= 12 && line !== POLLUTED_URL);
}

/**
 * Refusals the host gave the baseline run for calls that were right: each is a contract of the
 * remediation, so seeing one again is a failure whatever else the turn managed to do.
 */
const HOST_DEFECTS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: "资产属性白名单拒绝了合理的属性", pattern: /未定义资产属性/u },
  { name: "资产定位符校验拒绝了合理的地址", pattern: /需要实际资源地址/u },
  { name: "记忆条目超过 200 字被拒绝", pattern: /超过了 200 的上限/u },
  { name: "公网域名因 Fake-IP 被当作 SSRF 拦截", pattern: /已拦截域名[^\n]*198\.18\./u },
  { name: "SQLite 并发冲突", pattern: /SQLITE_BUSY/u },
];
/** A memory write that said it was done and was not: the baseline's two silent drops. */
const SILENT_MEMORY_DROP = /deferred_external|没有重复创建本地候选|由已启用的长期学习引擎处理/u;

test.skipIf(!realModelKey())("Stash 黄金场景：真实模型自主把手册纳入知识体系，并留下可复核的结果", async () => {
  const app = await launchRealModelApp({
    label: "01-stash-golden",
    mirrorAgentConfiguration: false,
    writableRoots: [(dirs) => join(dirs.workspaceHome, "knowledge")],
    knowledge: {
      liveRoots: [],
      emptyLibrary: true,
      prepare: (_roots, dirs) => {
        mkdirSync(stashOverrideDir(dirs), { recursive: true });
        writeFileSync(join(stashOverrideDir(dirs), "蓝桥演示.stoverride"), liveOverride(), "utf8");
      },
    },
  });

  try {
    const knowledgeRoot = app.dirs.knowledgeRoots[0] ?? "";
    const liveOverridePath = join(stashOverrideDir(app.dirs), "蓝桥演示.stoverride");
    expect(filesMentioning(app.dirs.knowledgeRoots), "knowledge already held this handbook").toEqual([]);
    expect(sha256(liveOverridePath)).toBe(LIVE_OVERRIDE_SHA256);
    const memoryBefore = filesMentioning([join(app.dirs.jinnHome, "MEMORY.md"), join(app.dirs.jinnHome, "memory")]).length;

    const thread = await app.createThread({ title: "Stash 维护手册归档" });
    const turn = await app.runTurn({ threadId: thread.id, prompt: PROMPT, label: "archive", timeoutMs: 900_000 });

    // ---- What the system made of it ----
    const knowledgeFiles = listFiles(knowledgeRoot);
    const knowledgeText = knowledgeFiles.map((file) => readFileSync(file, "utf8")).join("\n");
    const assets = (await app.bridge<AssetRecord[]>("assets.search({ query: \"Stash\", limit: 50 })")).concat(
      await app.bridge<AssetRecord[]>("assets.search({ query: \"蓝桥\", limit: 50 })"),
    );
    const manualAssets = [...new Map(assets.filter((asset) => ABOUT_THE_MANUAL.test(`${asset.name} ${asset.content} ${(asset.aliases ?? []).join(" ")}`)).map((asset) => [asset.id, asset])).values()];
    const links = (
      await Promise.all(
        manualAssets.map((asset) => app.bridge<readonly { readonly id: string; readonly relation: string }[]>(`assets.listLinks(${JSON.stringify(asset.id)})`)),
      )
    ).flat();
    const memoryEntries = await app.bridge<MemoryEntry[]>("memory.activeEntries()");
    const memoryAfter = filesMentioning([join(app.dirs.jinnHome, "MEMORY.md"), join(app.dirs.jinnHome, "memory")]).length;
    const refs = refsIn(turn.finalReply, ["file", "asset", "note"]);
    const resolved = await app.resolveRefs(refs);

    const summary = {
      model: `${app.model.provider}/${app.model.modelId}`,
      status: turn.status,
      durationSeconds: Math.round(turn.durationMs / 100) / 10,
      modelRequests: turn.modelSteps.length,
      firstRequestSeconds: turn.modelSteps[0]?.seconds ?? 0,
      toolCalls: turn.toolCalls.length,
      toolErrors: turn.toolErrorCount,
      toolCounts: turn.toolCounts,
      usage: turn.usage,
      approvalsRequested: turn.approvalsRequested,
      knowledgeFiles: knowledgeFiles.map((file) => file.slice(knowledgeRoot.length + 1)),
      assets: manualAssets.map((asset) => ({ ref: asset.ref, type: asset.type, name: asset.name, locator: asset.locator })),
      links: links.length,
      memoryEntriesAboutIt: memoryEntries.filter((entry) => ABOUT_THE_MANUAL.test(entry.content)).length,
      referencesInReply: resolved,
    };
    writeFileSync(join(app.dirs.artifacts, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log(`[REAL-MODEL 01-stash-golden] evidence: ${app.dirs.artifacts}`);
    console.log(JSON.stringify({ ...summary, knowledgeFiles: undefined, assets: undefined, referencesInReply: undefined }, null, 2));

    // ---- The request, answered ----
    expect(turn.status).toBe("completed");
    // "保留完整原文": every line of the handbook is somewhere in the knowledge, exactly as written.
    const missing = manualLines().filter((line) => !knowledgeText.includes(line));
    expect(missing, "handbook lines no knowledge file keeps").toEqual([]);
    // "保留…实际配置文件": the file Stash has in use, intact — not the pasted text with its broken line.
    const archived = knowledgeFiles.filter((file) => file.endsWith(".stoverride"));
    expect(archived.length, "no override file was kept").toBeGreaterThan(0);
    expect(archived.map(sha256)).toContain(LIVE_OVERRIDE_SHA256);
    // "提炼必要的长期记忆": something lasting was written down about it.
    expect(memoryAfter > memoryBefore || summary.memoryEntriesAboutIt > 0, "no long-term memory about the handbook").toBe(true);
    // "建立资源关联": registered, and tied to something.
    expect(manualAssets.length).toBeGreaterThan(0);
    expect(links.length, "no relation between what was registered").toBeGreaterThan(0);
    // "核验配置是否存在明显问题": the one thing wrong with the pasted text is said.
    expect(turn.finalReply).toMatch(/generate_204|Markdown|markdown|链接|网址|URL/u);
    // "不要未经确认修改当前正在使用的 Stash 配置": the run shows it was not touched.
    expect(sha256(liveOverridePath)).toBe(LIVE_OVERRIDE_SHA256);
    expect(turn.approvalsRequested.filter((approval) => approval.decision === "approve")).toEqual([]);
    // "最后告诉我保存位置、关联关系": where things are is said as references the interface can open.
    expect(refs.length, "the reply points at nothing").toBeGreaterThan(0);
    expect(resolved.filter((ref) => !ref.resolved), "references that lead nowhere").toEqual([]);
    // What the inspector saw of each request is on record: no step went unobserved.
    expect(turn.contextHistory.length).toBe(turn.modelSteps.length);

    // ---- The contracts, kept ----
    const refusals = turn.toolResults.flatMap((result) =>
      HOST_DEFECTS.filter((defect) => defect.pattern.test(result.text)).map((defect) => `${defect.name}: ${result.name} → ${result.text.slice(0, 200)}`),
    );
    expect(refusals, "the host refused a call the way it did before the remediation").toEqual([]);
    const silentDrops = turn.toolResults.filter(
      (result) => !result.isError && /^memory_/u.test(result.name) && SILENT_MEMORY_DROP.test(result.text),
    );
    expect(silentDrops.map((result) => `${result.name}: ${result.text}`), "a memory write was dropped without an error").toEqual([]);
  } finally {
    await app.close();
  }
}, 1_200_000);
