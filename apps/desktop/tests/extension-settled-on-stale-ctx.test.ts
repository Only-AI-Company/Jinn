import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { sessionOfCtx } from "@jinn/host-sdk";
import jinnBrowserExtension from "../../../packages/pi-ext-browser/src/index";
import safetyExtension from "../../../packages/pi-ext-safety/src/index";
import { setJinnHostBridge, type JinnHostBridge } from "../src/shared/hostBridge";
import { testScopeResolver } from "./helpers/testScope";

/**
 * A session taken apart while its run was still going: the engine makes the ctx stale first, then
 * reports the run's end to the handlers. By then the host has ended that run already — a session is
 * taken apart only through the host's retire path, which takes back the run's cards, its trust record
 * and what it held in the browser. So the report leaves the handlers nothing to do; and the same
 * conversation may already be running a new turn, whose cards and browser state are not theirs to close.
 */

type Hook = (event: unknown, ctx: unknown) => unknown;

/** Loads an extension the way the engine does, and keeps its handlers by event name. */
function load(extension: (pi: ExtensionAPI) => void): Map<string, Hook> {
  const handlers = new Map<string, Hook>();
  extension(
    new Proxy({}, {
      get: (_target, name) =>
        name === "on"
          ? (event: string, hook: Hook) => void handlers.set(event, hook)
          : () => undefined,
    }) as ExtensionAPI,
  );
  return handlers;
}

/** A ctx as it is while its session is alive. */
const liveCtx = (): unknown => ({
  sessionManager: { getSessionId: () => "sess-9", getSessionFile: () => "/tmp/sess-9.jsonl", getEntries: () => [] },
});

/** A ctx as the engine leaves it once its session is disposed or replaced: every use throws. */
const STALE = "This extension ctx is stale after session replacement or reload.";
const staleCtx = (): unknown => ({
  sessionManager: {
    getSessionId: () => {
      throw new Error(STALE);
    },
    getSessionFile: () => {
      throw new Error(STALE);
    },
    getEntries: () => {
      throw new Error(STALE);
    },
  },
});

afterEach(() => {
  setJinnHostBridge(null);
});

describe("Which session a ctx belongs to", () => {
  it("is read while the ctx can be, and is `null` once it cannot", () => {
    expect(sessionOfCtx(liveCtx() as never)).toEqual({ sessionId: "sess-9", sessionFile: "/tmp/sess-9.jsonl" });
    expect(sessionOfCtx({ sessionManager: { getSessionId: () => "sess-9" } } as never)).toEqual({
      sessionId: "sess-9",
      sessionFile: undefined,
    });
    expect(sessionOfCtx(staleCtx() as never)).toBeNull();
  });
});

describe("The end of a run, reported to a stale ctx", () => {
  it("ends nothing again in the host: that run was ended when its session was retired", async () => {
    const ended: unknown[] = [];
    setJinnHostBridge(
      { protocolVersion: 1, resolveThreadId: (id: string) => id, safety: { endRun: async (run: unknown) => void ended.push(run) } } as unknown as JinnHostBridge,
      testScopeResolver,
    );
    const hooks = load(safetyExtension);
    await hooks.get("agent_start")!({}, liveCtx());

    // It does not fail either: until 2026-12-13 this read the ctx, and threw at exactly that moment.
    await expect(hooks.get("agent_settled")!({}, staleCtx())).resolves.toBeUndefined();
    expect(ended).toEqual([]);

    // With a ctx that can be read, the run is ended for the session it names.
    await hooks.get("agent_settled")!({}, liveCtx());
    expect(ended).toEqual([{ sessionId: "sess-9", sessionFile: "/tmp/sess-9.jsonl" }]);
  });

  it("closes nothing again in the browser, and throws at neither of the two reports", async () => {
    const ended: unknown[] = [];
    setJinnHostBridge(
      {
        protocolVersion: 1,
        resolveThreadId: (id: string) => id,
        browser: {
          getActivePage: async () => null,
          alwaysAskMatches: async () => false,
          beginAgentTool: async () => 1,
          endAgentTool: async () => undefined,
          endAgentRun: async (sessionId: unknown) => void ended.push(sessionId),
        },
        safety: { registerRiskClassifier: () => undefined },
      } as unknown as JinnHostBridge,
      testScopeResolver,
    );
    const hooks = load(jinnBrowserExtension);
    void hooks.get("session_start")!({}, liveCtx());

    await expect(hooks.get("agent_settled")!({}, staleCtx())).resolves.toBeUndefined();
    await expect(hooks.get("session_shutdown")!({}, staleCtx())).resolves.toBeUndefined();
    expect(ended).toEqual([]);

    // While the ctx reads, each report closes what the run took, once.
    await hooks.get("agent_settled")!({}, liveCtx());
    await hooks.get("session_shutdown")!({}, liveCtx());
    expect(ended).toEqual(["sess-9", "sess-9"]);
  });
});
