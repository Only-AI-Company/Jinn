import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { NEVER_OFFERED_TOOLS, PI_DEFAULT_TOOLS, TOOL_SEARCH_NAME } from "../../src/main/pi/toolPolicy";
import { addCustomProviderThroughSettings, currentThread, send } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";

/**
 * P0-2 capability-chain audit, on the real app (context-quality plan §4 P0-2).
 *
 * The 2026-12-20 notification failure was cross-layer drift: the tool was declared in one layer
 * and missing in another, and every piece passed its own unit test. So this probe reads the
 * running product's four views of the same truth — the actual wire request, the context
 * inspector's discovery view, the host tool metadata, and the source listing with its MCP probes —
 * and blocks when they disagree: a legal capability with no reachable path, a name offered without
 * a handler, or an unreachable-but-enabled server masquerading as an empty result. The inventory
 * it writes under artifacts/ is audit material only; nothing here enters the runtime.
 */

interface WireTool {
  readonly function?: { readonly name?: string; readonly description?: string };
  readonly name?: string;
}

const wireToolName = (tool: WireTool): string => tool.function?.name ?? tool.name ?? "";

describe("能力链审计：运行时四层一致", () => {
  let app: LaunchedApp;
  let deadPort = 0;
  let request: Record<string, unknown>;
  let activeTools: string[];
  let deferredTools: string[];
  let totalRegistered: number;
  let filteredOutCount: number;
  let metadata: readonly { readonly name: string; readonly description: string; readonly exposure?: string; readonly extensionId: string | null }[];
  let listing: readonly { readonly id: string; readonly sourceKind: string; readonly status: string; readonly errorMessage: string | null; readonly tools: readonly string[] }[];
  let unreachable: readonly string[];
  let activeNotInMetadata: readonly string[];

  beforeAll(async () => {
    // A port that is certain to refuse connections: held, then released.
    const doomed: Server = createServer();
    await new Promise<void>((resolve) => doomed.listen(0, "127.0.0.1", resolve));
    deadPort = (doomed.address() as { port: number }).port;
    await new Promise<void>((resolve) => doomed.close(() => resolve()));

    app = await launchApp({ env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    app.model.clear();
    const mcpServer = join(import.meta.dirname, "harness", "standaloneMcp.mjs");
    await app.bridge(
      `settings.upsertMcpServer('audit-live', { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}], description: "审计在线服务", exposure: "deferred", enabled: true })`,
    );
    await app.bridge(
      `settings.upsertMcpServer('audit-dead', { url: ${JSON.stringify(`http://127.0.0.1:${deadPort}/mcp`)}, description: "审计离线服务", enabled: true })`,
    );

    // One real request, so every layer below is what a turn actually saw — not a cached claim.
    app.model.enqueue({ text: "好的。" });
    await send(app.window, "审计：这轮你实际收到了哪些工具？");
    await app.window.waitForText("好的。", 30_000);
    await app.window.waitUntilGone({ name: "停止执行" }, 40_000);
    request = app.model.requests[app.model.requests.length - 1]!;

    const summary = await app.bridge<{
      history?: readonly { debug?: { capabilityDiscovery?: { activeTools: readonly string[]; deferredTools: readonly string[]; totalRegistered: number; filteredOutCount: number } } }[];
    }>(`chat.getContextSummary(${JSON.stringify((await currentThread(app.bridge)).id)})`);
    const discovery = summary.history?.[0]?.debug?.capabilityDiscovery;
    if (!discovery) throw new Error("No capabilityDiscovery view was captured; the audit cannot run.");
    activeTools = [...discovery.activeTools];
    deferredTools = [...discovery.deferredTools];
    totalRegistered = discovery.totalRegistered;
    filteredOutCount = discovery.filteredOutCount;

    metadata = await app.bridge("settings.listToolMetadata()");
    listing = await app.bridge("settings.listExtensions()");

    // A legal capability with no reachable path: registered and allowed, yet neither offered in
    // the request nor discoverable. Deferred, codemode and model-only tools are reachable through
    // tool_search (the exposure strings Pi's session factory hands out, sessionFactory.ts), so
    // only the rest count as unreachable. Pi builtins never enter listToolMetadata (extension
    // listing covers loaded extensions and probed MCP servers only), so the audited set names
    // them explicitly — a builtin that stops being offered turns red instead of going blind.
    const metadataNames = metadata.map((tool) => tool.name);
    const searchable = new Set(metadata.filter((tool) => ["deferred", "codemode", "model-only"].includes(tool.exposure ?? "")).map((tool) => tool.name));
    const reachable = new Set([...activeTools, ...deferredTools, ...searchable]);
    const justified = new Set<string>([...NEVER_OFFERED_TOOLS]);
    const monitored = [...metadataNames, ...PI_DEFAULT_TOOLS, TOOL_SEARCH_NAME];
    unreachable = monitored.filter((name) => !reachable.has(name) && !justified.has(name));
    // The ledger must account for every active name: anything active but absent from metadata
    // (and not a named builtin) is a view the audit cannot see, so it blocks until classified.
    activeNotInMetadata = activeTools.filter((name) => !metadataNames.includes(name) && !PI_DEFAULT_TOOLS.includes(name) && name !== TOOL_SEARCH_NAME);
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("首请求、发现视图、工具元数据三层互证，无不可达的合法能力", () => {
    const wireTools = Array.isArray(request.tools) ? (request.tools as WireTool[]).map(wireToolName) : [];
    expect(wireTools.length, "the request offered no tools at all").toBeGreaterThan(0);
    // The inspector and the wire must name the same active tools, or a layer drifted (the E5 class).
    expect([...wireTools].sort()).toEqual([...activeTools].sort());
    // A deferred tool must never appear in the request, and vice versa.
    expect(wireTools.filter((name) => deferredTools.includes(name))).toEqual([]);
    // Every offered tool carries a description: without it the model cannot judge when to use it.
    const undescribed = (request.tools as WireTool[]).filter((tool) => !(tool.function?.description ?? "").trim());
    expect(undescribed.map(wireToolName), "offered tools without a description").toEqual([]);
    // The blocking check: nothing legal is unreachable.
    expect(unreachable, "registered and allowed tools with neither an active nor a discoverable path").toEqual([]);
    // Every active name must be accountable in the metadata (or be a named builtin): a view the
    // audit cannot see is the drift this probe exists for.
    expect(activeNotInMetadata, "active tools with no metadata entry").toEqual([]);
    // The always-excluded set must not surface in any view.
    for (const name of NEVER_OFFERED_TOOLS) {
      expect(activeTools).not.toContain(name);
      expect(deferredTools).not.toContain(name);
      expect(metadata.some((tool) => tool.name === name), `${name} present in tool metadata`).toBe(false);
    }
  });

  test("离线的启用服务披露为错误而非空结果，其工具不出现在任何可调用面", () => {
    const dead = listing.find((item) => item.id === "mcp:audit-dead");
    expect(dead, "the offline server is missing from the listing entirely").toBeTruthy();
    expect(dead!.status, `offline server status: ${dead?.status} — ${dead?.errorMessage ?? "no error disclosed"}`).toBe("error");
    expect(dead!.errorMessage ?? "", "an offline server must say what failed").not.toHaveLength(0);
    expect(dead!.tools ?? []).toEqual([]);
    const live = listing.find((item) => item.id === "mcp:audit-live");
    expect(live, "the live server is missing from the listing").toBeTruthy();
    expect(live!.status).toBe("ready");
    expect([...live!.tools].sort()).toEqual(["mcp__audit_live__hello", "mcp__audit_live__try_write"]);

    const callable = new Set([...activeTools, ...deferredTools]);
    const wireTools = new Set(Array.isArray(request.tools) ? (request.tools as WireTool[]).map(wireToolName) : []);
    expect([...callable, ...wireTools].filter((name) => name.startsWith("mcp__audit_dead__"))).toEqual([]);
    // Metadata is the view that feeds tool_search: a dead server's tools must not surface there either.
    expect(metadata.some((tool) => tool.name.startsWith("mcp__audit_dead__")), "dead server's tool present in tool metadata").toBe(false);
    // The live deferred server must be discoverable in the session: the discovery view does not
    // count MCP tools as deferred (they reach the model through tool_search instead), so the
    // discoverable path is asserted on the metadata's exposure — and the payload must say the
    // server exists, so the model can go looking at all.
    const liveTools = metadata.filter((tool) => tool.name.startsWith("mcp__audit_live__"));
    expect(liveTools.map((tool) => tool.name).sort()).toEqual(["mcp__audit_live__hello", "mcp__audit_live__try_write"]);
    for (const tool of liveTools) {
      expect(["deferred", "codemode", "model-only"], `${tool.name} exposure is ${tool.exposure ?? "none"} — not discoverable by tool_search`).toContain(tool.exposure ?? "");
    }
    expect(JSON.stringify(request)).toContain("审计在线服务");
  });

  test("审计清单落盘（只用于审计，不进入运行时）", () => {
    const inventory = {
      generatedAt: new Date().toISOString(),
      counts: { totalRegistered, active: activeTools.length, deferred: deferredTools.length, filteredOut: filteredOutCount, metadata: metadata.length },
      wireTools: Array.isArray(request.tools) ? (request.tools as WireTool[]).map((tool) => wireToolName(tool)).sort() : [],
      activeTools: [...activeTools].sort(),
      deferredTools: [...deferredTools].sort(),
      unreachable,
      activeNotInMetadata,
      metadata: metadata
        .map((tool) => ({ name: tool.name, extensionId: tool.extensionId, exposure: tool.exposure ?? null, descriptionChars: tool.description.length }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      sources: listing
        .map((item) => ({ id: item.id, sourceKind: item.sourceKind, status: item.status, errorMessage: item.errorMessage, tools: item.tools }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
    writeFileSync(join(app.dirs.artifacts, "capability-audit.json"), JSON.stringify(inventory, null, 2), "utf8");
    expect(totalRegistered).toBeGreaterThanOrEqual(activeTools.length + deferredTools.length);
  });
});
