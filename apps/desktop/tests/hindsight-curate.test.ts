import { afterEach, describe, expect, it, vi } from "vitest";
import { setJinnHostBridge, type JinnHostBridge } from "../../../packages/host-sdk/src/index";
import { registerHindsightTools } from "../../../packages/pi-ext-hindsight/src/tools";
import { DEFAULT_HINDSIGHT_CONFIG, EXTENSION_ID } from "../../../packages/pi-ext-hindsight/src/config";

type RegisteredTool = {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }>;
};

function setupCurateRig(options: {
  getTurnTrust?: () => Promise<{ isExplicit: boolean; isExplicitRetract: boolean; isPersonsOwn: boolean }>;
  goalId?: string | null;
}) {
  const cursors = new Map<string, string>([
    [`${EXTENSION_ID}:config:enabled`, "true"],
    [`${EXTENSION_ID}:config:baseUrl`, DEFAULT_HINDSIGHT_CONFIG.baseUrl],
    [`${EXTENSION_ID}:config:bankId`, "jinn-test"],
    [`ext:${EXTENSION_ID}:config:enabled`, "true"],
    [`ext:${EXTENSION_ID}:config:baseUrl`, DEFAULT_HINDSIGHT_CONFIG.baseUrl],
    [`ext:${EXTENSION_ID}:config:bankId`, "jinn-test"],
    ["config:enabled", "true"],
    ["config:baseUrl", DEFAULT_HINDSIGHT_CONFIG.baseUrl],
    ["config:bankId", "jinn-test"],
  ]);
  const bridge = {
    protocolVersion: 1,
    resolveThreadId: (id: string) => id,
    safety: { redactSecrets: async (text: string) => text },
    cursors: {
      get: async (ext: string, key: string) => {
        const val = cursors.get(`${ext}:${key}`);
        return val === undefined
          ? null
          : { extensionId: ext, cursorKey: key, cursorValue: val, watchedRefs: [], updatedAt: "", lastError: null, failCount: 0 };
      },
      set: async (ext: string, key: string, value: string) => {
        cursors.set(`${ext}:${key}`, value);
        return { extensionId: ext, cursorKey: key, cursorValue: value, watchedRefs: [], updatedAt: "", lastError: null, failCount: 0 };
      },
    },
    memory: {
      resolveSessionScope: async () => ({ goalId: options.goalId ?? null, projectRoot: null }),
      ...(options.getTurnTrust ? { getTurnTrust: options.getTurnTrust } : {}),
    },
  } as unknown as JinnHostBridge;
  setJinnHostBridge(bridge, () => ({
    extensionId: EXTENSION_ID,
    facets: ["cursors", "safety", "memory"],
  }));

  const tools = new Map<string, RegisteredTool>();
  registerHindsightTools({
    registerTool: (tool: RegisteredTool) => {
      tools.set(tool.name, tool);
    },
  } as never);

  const ctx = {
    sessionManager: {
      getSessionId: () => "sess-1",
      getSessionFile: () => "/tmp/sess-1.jsonl",
    },
  };
  return { tool: tools.get("hindsight_curate")!, tools, ctx };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("hindsight_curate guards and rollback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setJinnHostBridge(null);
  });

  it("refuses to overwrite user-confirmed facts when host getTurnTrust is false", async () => {
    vi.stubGlobal("fetch", async () =>
      jsonResp({
        id: "mem-user-1",
        text: "Casey 喜欢极简界面",
        type: "world",
        document_id: "turn-doc-1",
        tags: ["global", "source:user"],
      }),
    );
    const { tool, ctx } = setupCurateRig({
      getTurnTrust: async () => ({ isExplicit: false, isExplicitRetract: false, isPersonsOwn: false }),
    });
    const res = await tool.execute(
      "call-1",
      { memoryId: "mem-user-1", action: "edit", text: "Casey 喜欢花哨界面" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.ok).toBe(false);
    expect(res.details.reason).toBe("user_authority_protected");
  });

  it("refuses cross-scope target memory", async () => {
    vi.stubGlobal("fetch", async () =>
      jsonResp({
        id: "mem-goal-b",
        text: "仅属于 Goal B",
        type: "world",
        document_id: "turn-doc-b",
        tags: ["goal:B", "source:work_summary"],
      }),
    );
    const { tool, ctx } = setupCurateRig({ goalId: "A" });
    const res = await tool.execute(
      "call-2",
      { memoryId: "mem-goal-b", action: "edit", text: "试图跨作用域修改" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.ok).toBe(false);
  });

  it("refuses immutable observation units", async () => {
    vi.stubGlobal("fetch", async () =>
      jsonResp({
        id: "obs-1",
        text: "归并后的观察",
        type: "observation",
        tags: ["global"],
      }),
    );
    const { tool, ctx } = setupCurateRig({});
    const res = await tool.execute(
      "call-3",
      { memoryId: "obs-1", action: "invalidate", reason: "test" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.ok).toBe(false);
    expect(res.details.reason).toBe("observation_immutable");
  });

  it("rejects secret shapes in edit text", async () => {
    let patched = false;
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") patched = true;
      return jsonResp({
        id: "mem-inferred",
        text: "普通记录",
        type: "world",
        document_id: "turn-doc-2",
        tags: ["global", "source:work_summary"],
      });
    });
    const { tool, ctx } = setupCurateRig({});
    const res = await tool.execute(
      "call-4",
      { memoryId: "mem-inferred", action: "edit", text: "API key sk-1234567890abcdef" },
      undefined,
      undefined,
      ctx,
    );
    expect(res.details.ok).toBe(false);
    expect(patched).toBe(false);
  });

  it("rolls back old memory to valid without reusing an aborted signal when upgrade_authority retain fails", async () => {
    const patchCalls: { body: unknown; aborted?: boolean }[] = [];
    const controller = new AbortController();
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET") {
        return jsonResp({
          id: "mem-up-1",
          text: "旧推断",
          type: "world",
          document_id: "turn-doc-up",
          tags: ["global", "source:work_summary"],
        });
      }
      if (method === "PATCH") {
        patchCalls.push({
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          aborted: init?.signal?.aborted,
        });
        return jsonResp({ id: "mem-up-1", text: "旧推断", state: "valid" });
      }
      if (method === "POST" && url.endsWith("/memories")) {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      }
      return jsonResp({}, 404);
    });
    const { tool, ctx } = setupCurateRig({
      getTurnTrust: async () => ({ isExplicit: true, isExplicitRetract: true, isPersonsOwn: true }),
    });
    const res = await tool.execute(
      "call-5",
      {
        memoryId: "mem-up-1",
        action: "upgrade_authority",
        text: "新确认事实",
        newTags: ["source:local_memory_sync", "topic:clean"],
      },
      controller.signal,
      undefined,
      ctx,
    );
    expect(res.details.ok).toBe(false);
    expect(res.details.reverted).toBe(true);
    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]?.body).toEqual({ state: "valid", reason: "rollback after retain failure" });
    expect(patchCalls[1]?.aborted).not.toBe(true);
  });

  it("hindsight_recall outputs id= alongside doc= so hindsight_curate can reference units directly", async () => {
    vi.stubGlobal("fetch", async () =>
      jsonResp({
        results: [
          {
            id: "mem-unit-42",
            text: "Stash uses fallback group for Japan nodes",
            type: "world",
            scores: { final: 0.91 },
            document_id: "turn-doc-42",
            tags: ["global", "source:user"],
          },
        ],
      }),
    );
    const { tools, ctx } = setupCurateRig({});
    const recallTool = tools.get("hindsight_recall")!;
    const reply = await recallTool.execute("call-recall", { query: "Stash" }, undefined, undefined, ctx);
    expect(reply.details.ok).toBe(true);
    expect(reply.content[0]?.text).toContain("id=mem-unit-42");
    expect(reply.content[0]?.text).toContain("doc=turn-doc-42");
  });
});
