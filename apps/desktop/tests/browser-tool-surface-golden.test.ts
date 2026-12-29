import { requiredByTool } from "./helpers/browserSchema";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readableSize, TOOL_TEXT_BUDGET_BYTES, BROWSER_INTENT_FIELD, BROWSER_MCP_PREFIX, needsBrowserIntent, setJinnHostBridge } from "@jinn/host-sdk";
import jinnBrowserExtension from "../../../packages/pi-ext-browser/src/index";
import { BrowserCdpClientSession } from "../src/main/browser/electronCdpSession";
import { DISABLED_MCP_TOOLS } from "../src/main/browser/playwrightMcpBackend";
import { PlaywrightMcpHost } from "../src/main/browser/playwrightMcpServer";
import { testScopeResolver } from "./helpers/testScope";
import { safetyBridgeStub } from "./helpers/vaultTestKit";

/**
 * The real `@playwright/mcp` tools list as Jinn exposes it to the model.
 *
 * Boots a real `PlaywrightMcpHost` backed by the installed `@playwright/mcp` package, requests
 * `tools/list` over its authenticated Streamable HTTP endpoint, and verifies:
 * 1. The 6 withheld tools are absent (26 tools remain).
 * 2. Every tool has a concise Chinese description and bounded total schema size.
 * 3. Every tool that can change something declares a required `intent` (optional on navigate).
 * 4. Required arguments remain callable across upstream wording and annotation changes.
 */

interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly properties?: Record<string, unknown>;
    readonly required?: readonly string[];
  };
}

let tempDir: string | null = null;
let host: PlaywrightMcpHost | null = null;

afterEach(async () => {
  setJinnHostBridge(null);
  await host?.close();
  host = null;
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

async function fetchPresentedTools(): Promise<ListedTool[]> {
  tempDir = mkdtempSync(join(tmpdir(), "jinn-pw-surface-"));
  host = new PlaywrightMcpHost("http://127.0.0.1:1", tempDir);
  await host.start();
  const entry = host.toPiMcpEntry();
  // The builtin entry is an HTTP entry; the union type also admits stdio, which has neither field.
  const httpConfig = entry.config as { url: string; headers?: Record<string, string> };
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(httpConfig.headers ?? {}),
  };

  const initRes = await fetch(httpConfig.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "jinn-test", version: "1.0.0" } },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();

  const listRes = await fetch(httpConfig.url, {
    method: "POST",
    headers: { ...headers, "mcp-session-id": sessionId! },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
  expect(listRes.status).toBe(200);
  const payload = (await listRes.json()) as { result: { tools: ListedTool[] } };
  return payload.result.tools;
}

describe("Built-in browser tool surface (real @playwright/mcp)", () => {
  it("preserves browser calls, intent requirements and the schema budget", async () => {
    const tools = await fetchPresentedTools();
    const names = tools.map((tool) => tool.name);

    expect(tools.find(tool => tool.name === "browser_snapshot")?.description).toContain(readableSize(TOOL_TEXT_BUDGET_BYTES));
    expect(names.sort()).toEqual(Object.keys(requiredByTool).sort());
    expect(Object.fromEntries(tools.map((tool) => [tool.name, [...(tool.inputSchema.required ?? [])].sort()])))
      .toEqual(requiredByTool);
    for (const hidden of DISABLED_MCP_TOOLS) {
      expect(names).not.toContain(hidden);
    }

    for (const tool of tools) {
      // Every top-level description is written in Chinese for the boss.
      expect(/[\u4e00-\u9fa5]/u.test(tool.description), `${tool.name} description should be Chinese`).toBe(true);
      const piName = `${BROWSER_MCP_PREFIX}${tool.name}`;
      const required = tool.inputSchema.required ?? [];
      const props = tool.inputSchema.properties ?? {};
      // The approval classifier distinguishes cancellation from handing data to a page by these fields.
      if (tool.name === "browser_file_upload" || tool.name === "browser_drop") {
        expect(props.paths).toMatchObject({ type: "array", items: { type: "string" } });
        const fields = tool.name === "browser_drop" ? ["data", "element", "paths", "target"] : ["paths"];
        expect(Object.keys(props).sort()).toEqual(fields);
      }
      if (tool.name === "browser_drop") {
        expect(props.data).toMatchObject({ type: "object", additionalProperties: { type: "string" } });
      }
      if (tool.name === "browser_handle_dialog") {
        expect(props).toMatchObject({ accept: { type: "boolean" }, promptText: { type: "string" } });
      }
      if (needsBrowserIntent(piName)) {
        expect(required, `${tool.name} must require intent`).toContain(BROWSER_INTENT_FIELD);
        expect(props[BROWSER_INTENT_FIELD]).toBeDefined();
      } else if (tool.name === "browser_navigate") {
        expect(required).not.toContain(BROWSER_INTENT_FIELD);
        expect(props[BROWSER_INTENT_FIELD]).toBeDefined();
      } else {
        expect(props[BROWSER_INTENT_FIELD], `${tool.name} should not take intent`).toBeUndefined();
      }
    }

    // Compact JSON size dropped from 35.8K (before B6) to under 25K.
    const compactSize = JSON.stringify(tools).length;
    expect(compactSize).toBeLessThan(22_000);
  });

  it("classifies every exposed mutating or nature-decided Playwright tool in pi-ext-browser (no unclassified gap)", async () => {
    const tools = await fetchPresentedTools();
    const classified = new Set<string>();
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    const bridge = safetyBridgeStub({
      evaluateToolCall: async () => ({ allow: true, threadId: "t1" }),
      redactSecrets: async (text) => text,
      spillLargeOutput: async () => ({ blobPath: "/tmp/x", totalBytes: 0 }),
    });
    const patchedBridge = {
      ...bridge,
      safety: {
        ...bridge.safety,
        registerRiskClassifier: (_sessionId: string, toolName: string) => {
          classified.add(toolName);
        },
      },
    };
    setJinnHostBridge(patchedBridge as never, testScopeResolver);
    jinnBrowserExtension({
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
      registerTool: () => undefined,
    } as never);
    await handlers.get("session_start")!({}, { sessionManager: { getSessionId: () => "sess-contract" } });

    const NATURE_TOOLS = new Set(["browser_file_upload", "browser_drop", "browser_handle_dialog"]);
    const READ_ONLY_SAFE = new Set([
      "browser_snapshot",
      "browser_find",
      "browser_hover",
      "browser_take_screenshot",
      "browser_pdf_save",
      "browser_tabs",
      "browser_navigate_back",
      "browser_wait_for",
      "browser_console_messages",
      "browser_resize",
      "browser_mouse_wheel",
    ]);

    for (const tool of tools) {
      const piName = `${BROWSER_MCP_PREFIX}${tool.name}`;
      const isIntentRequired = needsBrowserIntent(piName);
      const isNavigate = tool.name === "browser_navigate";
      const isNature = NATURE_TOOLS.has(tool.name);
      const isReadOnly = READ_ONLY_SAFE.has(tool.name);
      expect(
        Number(isIntentRequired) + Number(isNavigate) + Number(isNature) + Number(isReadOnly),
        `tool ${tool.name} must belong to exactly one safety bucket`,
      ).toBe(1);
      if (isIntentRequired || isNavigate || isNature) {
        expect(classified.has(piName), `${piName} must have a registered risk classifier`).toBe(true);
      }
    }
  });

  it("reports unsupported browser-level and page-level CDP commands through the relay delegate", async () => {
    const unsupported: Array<{ scope: string; method: string; profileId: string }> = [];
    const responses: Array<Record<string, unknown>> = [];
    const target = {
      tabId: "tab-1",
      targetId: "t-1",
      url: "https://example.com",
      title: "Example",
      browserContextId: "ctx-1",
    };
    const session = new BrowserCdpClientSession(
      {
        profileId: "default",
        browserProduct: "Chrome/146.0.0.0",
        userAgent: "Chrome/146.0.0.0",
        listTargets: async () => [target],
        ensureAtLeastOneTarget: async () => [target],
        createTarget: async () => target,
        closeTarget: async () => true,
        activateTarget: async () => undefined,
        setDownloadBehavior: async () => undefined,
        sendToTab: async (_tabId, method) => {
          if (method === "Page.unknownFutureCommand") throw new Error("'Page.unknownFutureCommand' wasn't found");
          return {};
        },
        printToPdf: async () => Buffer.from("%PDF-1.4"),
        onPageCommand: () => undefined,
        onUnsupportedCommand: (event) => unsupported.push(event),
        sendStorageCommand: async () => ({}),
      },
      (encoded) => responses.push(JSON.parse(encoded) as Record<string, unknown>),
    );

    session.receive(JSON.stringify({ id: 1, method: "Browser.futureExperimentalThing", params: {} }));
    session.receive(JSON.stringify({ id: 2, method: "Target.setAutoAttach", params: { autoAttach: true } }));
    await new Promise((r) => setTimeout(r, 20));
    const attached = responses.find((m) => m.method === "Target.attachedToTarget") as { params?: { sessionId?: string } } | undefined;
    expect(attached?.params?.sessionId).toBeTruthy();

    session.receive(
      JSON.stringify({
        id: 3,
        method: "Page.unknownFutureCommand",
        sessionId: attached!.params!.sessionId,
        params: {},
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    session.close();

    expect(unsupported).toEqual([
      { scope: "browser", method: "Browser.futureExperimentalThing", profileId: "default" },
      { scope: "page", method: "Page.unknownFutureCommand", profileId: "default" },
    ]);
  });
});
