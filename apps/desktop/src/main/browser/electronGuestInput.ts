import type { Debugger, KeyboardInputEvent, WebContents } from "electron";

type ModifierName = NonNullable<KeyboardInputEvent["modifiers"]>[number];

const FOCUS_ROUTED_INPUT = new Set(["Input.insertText", "Input.dispatchKeyEvent"]);
const EDITING_COMMANDS = new Set(["selectAll", "undo", "redo"]);

const ARROW_KEYS: Readonly<Record<string, string>> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

const NAMED_KEYS = new Set([
  "Backspace",
  "Tab",
  "Enter",
  "Escape",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "PrintScreen",
]);

const MODIFIER_BITS: ReadonlyArray<readonly [number, ModifierName]> = [
  [1, "alt"],
  [2, "control"],
  [4, "meta"],
  [8, "shift"],
];

const FOCUSED_DOCUMENT_EXPR = `(() => {
  let doc = document;
  for (;;) {
    const active = doc.activeElement;
    if (active?.tagName !== "IFRAME" && active?.tagName !== "FRAME") return doc;
    if (!active.contentDocument) return null;
    doc = active.contentDocument;
  }
})()`;

const FOCUSED_CROSS_SITE_FRAME_EXPR = `(() => {
  let doc = document;
  for (;;) {
    const active = doc.activeElement;
    if (active?.tagName !== "IFRAME" && active?.tagName !== "FRAME") return null;
    if (!active.contentDocument) return active;
    doc = active.contentDocument;
  }
})()`;

const KEY_WATCH_GLOBAL = "globalThis.__jinnGuestKeyWatch";
const pointerQueues = new WeakMap<WebContents, Promise<unknown>>();
const keyQueues = new WeakMap<WebContents, Promise<unknown>>();
const screenshotQueues = new WeakMap<WebContents, Promise<unknown>>();

function keyCodeFor(key: string): string | null {
  if ([...key].length === 1) return key;
  if (ARROW_KEYS[key]) return ARROW_KEYS[key]!;
  return NAMED_KEYS.has(key) || /^F(?:[1-9]|1\d|2[0-4])$/u.test(key) ? key : null;
}

/** Converts a CDP `Input.dispatchKeyEvent` payload into Electron `sendInputEvent` keyboard events. */
export function toKeyboardInputEvents(params: Readonly<Record<string, unknown>>): KeyboardInputEvent[] {
  const bits = typeof params.modifiers === "number" ? params.modifiers : 0;
  const modifiers: ModifierName[] = [];
  for (const [bit, name] of MODIFIER_BITS) {
    if (bits & bit) modifiers.push(name);
  }
  const text = typeof params.text === "string" ? params.text : "";
  const chars: KeyboardInputEvent[] = [...text].map((char) => ({ type: "char", keyCode: char, modifiers }));
  const keyCode = keyCodeFor(typeof params.key === "string" ? params.key : "");
  switch (params.type) {
    case "keyDown":
      return [...(keyCode ? [{ type: "rawKeyDown" as const, keyCode, modifiers }] : []), ...chars];
    case "rawKeyDown":
      return keyCode ? [{ type: "rawKeyDown", keyCode, modifiers }] : [];
    case "keyUp":
      return keyCode ? [{ type: "keyUp", keyCode, modifiers }] : [];
    case "char":
      return chars;
    default:
      return [];
  }
}

function enqueueFor<T>(map: WeakMap<WebContents, Promise<unknown>>, wc: WebContents, work: () => Promise<T>): Promise<T> {
  const previous = map.get(wc) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(work);
  map.set(wc, current);
  return current.finally(() => {
    if (map.get(wc) === current) map.delete(wc);
  });
}

async function evaluateValue(debuggee: Debugger, expression: string, sessionId?: string): Promise<unknown> {
  const reply = (await debuggee.sendCommand(
    "Runtime.evaluate",
    { expression, returnByValue: true },
    sessionId,
  )) as { readonly result?: { readonly value?: unknown } };
  return reply.result?.value;
}

async function locateCrossSiteFocusedFrame(
  debuggee: Debugger,
  frameSessions: ReadonlyMap<string, string>,
): Promise<string | null> {
  if (frameSessions.size === 0) return null;
  let sessionId: string | undefined;
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const evalRes = (await debuggee.sendCommand(
        "Runtime.evaluate",
        { expression: FOCUSED_CROSS_SITE_FRAME_EXPR },
        sessionId,
      )) as { readonly result?: { readonly objectId?: string } };
      const objectId = evalRes.result?.objectId;
      if (!objectId) return sessionId ?? null;
      const described = (await debuggee
        .sendCommand("DOM.describeNode", { objectId }, sessionId)
        .finally(() => {
          void debuggee.sendCommand("Runtime.releaseObject", { objectId }, sessionId).catch(() => undefined);
        })) as { readonly node?: { readonly frameId?: string } };
      const next = described.node?.frameId ? frameSessions.get(described.node.frameId) : undefined;
      if (!next) return null;
      sessionId = next;
    } catch {
      return null;
    }
  }
  return null;
}

async function locateCrossSiteFrameAtPoint(
  debuggee: Debugger,
  frameSessions: ReadonlyMap<string, string>,
  params: Readonly<Record<string, unknown>>,
): Promise<{ readonly sessionId: string; readonly params: Record<string, unknown> } | null> {
  if (params.type === "mouseWheel" || frameSessions.size === 0) return null;
  let x = params.x;
  let y = params.y;
  if (typeof x !== "number" || typeof y !== "number") return null;
  let sessionId: string | undefined;
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const metrics = (await debuggee.sendCommand("Page.getLayoutMetrics", {}, sessionId)) as {
        readonly cssLayoutViewport?: { readonly pageX: number; readonly pageY: number };
      };
      const scroll = metrics.cssLayoutViewport ?? { pageX: 0, pageY: 0 };
      const hit = (await debuggee.sendCommand(
        "DOM.getNodeForLocation",
        { x: Math.round(x + scroll.pageX), y: Math.round(y + scroll.pageY), includeUserAgentShadowDOM: true },
        sessionId,
      )) as { readonly backendNodeId: number };
      const described = (await debuggee.sendCommand(
        "DOM.describeNode",
        { backendNodeId: hit.backendNodeId },
        sessionId,
      )) as { readonly node?: { readonly frameId?: string } };
      const next = described.node?.frameId ? frameSessions.get(described.node.frameId) : undefined;
      if (!next || next === sessionId) break;
      const box = (await debuggee.sendCommand(
        "DOM.getBoxModel",
        { backendNodeId: hit.backendNodeId },
        sessionId,
      )) as { readonly model?: { readonly content: readonly number[] } };
      const content = box.model?.content;
      if (!content || content.length < 8) break;
      const xs = content.filter((_, idx) => idx % 2 === 0);
      const ys = content.filter((_, idx) => idx % 2 === 1);
      const left = Math.min(...xs);
      const top = Math.min(...ys);
      if (x < left || x >= Math.max(...xs) || y < top || y >= Math.max(...ys)) break;
      x -= left;
      y -= top;
      sessionId = next;
    } catch {
      break;
    }
  }
  return sessionId ? { sessionId, params: { ...params, x, y } } : null;
}

async function sendSerializedScreenshot(
  wc: WebContents,
  debuggee: Debugger,
  params: Readonly<Record<string, unknown>>,
  isVisible: boolean,
): Promise<unknown> {
  return enqueueFor(screenshotQueues, wc, async () => {
    let nudger: ReturnType<typeof setInterval> | null = null;
    if (!isVisible) {
      nudger = setInterval(() => {
        if (!wc.isDestroyed()) void wc.capturePage().catch(() => undefined);
      }, 250);
    }
    try {
      const cdpPromise = debuggee.sendCommand("Page.captureScreenshot", { ...params });
      if (isVisible) return await cdpPromise;
      // Nudge one frame immediately for hidden views so Chromium's compositor answers CDP capture promptly.
      void wc.capturePage().catch(() => undefined);
      const fallback = new Promise<unknown>((resolve, reject) => {
        setTimeout(() => {
          if (wc.isDestroyed()) {
            reject(new Error("Page closed during screenshot"));
            return;
          }
          void wc
            .capturePage()
            .then((img) => {
              const format = params.format === "jpeg" ? "jpeg" : "png";
              const quality = typeof params.quality === "number" ? params.quality : 85;
              const buf = format === "jpeg" ? img.toJPEG(quality) : img.toPNG();
              resolve({ data: buf.toString("base64") });
            })
            .catch(reject);
        }, 2_500);
      });
      return await Promise.race([cdpPromise, fallback]);
    } finally {
      if (nudger) clearInterval(nudger);
    }
  });
}

async function sendUnfocusedKeyEvent(
  wc: WebContents,
  debuggee: Debugger,
  params: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const rawCmds = Array.isArray(params.commands) ? params.commands : [];
  const commands = rawCmds.filter((c): c is string => typeof c === "string" && EDITING_COMMANDS.has(c));
  return enqueueFor(keyQueues, wc, async () => {
    if (commands.length > 0) {
      await evaluateValue(
        debuggee,
        `(() => { const view = ${FOCUSED_DOCUMENT_EXPR}?.defaultView; if (!view) return 0;
          const watch = { view, event: null, listener: (ev) => { watch.event ??= ev; } };
          ${KEY_WATCH_GLOBAL} = watch; view.addEventListener("keydown", watch.listener, true); return 0; })()`,
      );
    }
    const release = `(() => { const watch = ${KEY_WATCH_GLOBAL}; delete ${KEY_WATCH_GLOBAL};
      watch?.view.removeEventListener("keydown", watch.listener, true); return watch; })()`;
    try {
      for (const ev of toKeyboardInputEvents(params)) {
        wc.sendInputEvent(ev);
      }
    } catch (error) {
      if (commands.length > 0) await evaluateValue(debuggee, `${release}, 0`).catch(() => undefined);
      throw error;
    }
    await evaluateValue(
      debuggee,
      commands.length === 0
        ? "0"
        : `(() => { if (${release}?.event?.defaultPrevented) return 0;
            const doc = ${FOCUSED_DOCUMENT_EXPR}; for (const name of ${JSON.stringify(commands)}) doc?.execCommand(name); return 0; })()`,
    ).catch(() => undefined);
    return {};
  });
}

/**
 * Safely dispatches a page-level CDP command onto an Electron `WebContentsView`'s debugger:
 * - Intercepts `Page.reload` / `Page.stopLoading` so Electron never reloads the embedder window.
 * - Routes unfocused keyboard/text input directly into `webContents` so background Agent runs never
 *   type into Jinn's Chat composer.
 * - Serializes screenshots and nudges hidden compositing so offscreen captures never stall.
 */
export async function dispatchGuestPageCommand(opts: {
  readonly webContents: WebContents;
  readonly debuggee: Debugger;
  readonly isVisible: boolean;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly childSessionId?: string;
  readonly frameSessions: ReadonlyMap<string, string>;
}): Promise<unknown> {
  const { webContents: wc, debuggee, isVisible, method, params, childSessionId, frameSessions } = opts;
  if (childSessionId !== undefined) {
    return debuggee.sendCommand(method, { ...params }, childSessionId);
  }
  if (method === "Page.reload") {
    if (params.ignoreCache === true) wc.reloadIgnoringCache();
    else wc.reload();
    return {};
  }
  if (method === "Page.stopLoading") {
    wc.stop();
    return {};
  }
  if (method === "Page.captureScreenshot") {
    return sendSerializedScreenshot(wc, debuggee, params, isVisible);
  }
  if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchTouchEvent") {
    return enqueueFor(pointerQueues, wc, async () => {
      const routed = !isVisible ? await locateCrossSiteFrameAtPoint(debuggee, frameSessions, params) : null;
      return routed
        ? debuggee.sendCommand(method, routed.params, routed.sessionId)
        : debuggee.sendCommand(method, { ...params });
    });
  }
  if (!FOCUS_ROUTED_INPUT.has(method) || wc.focusedFrame) {
    return debuggee.sendCommand(method, { ...params });
  }
  const hasSameOriginFocus = (await evaluateValue(debuggee, `${FOCUSED_DOCUMENT_EXPR} !== null`).catch(() => true)) === true;
  if (!hasSameOriginFocus) {
    const crossSiteSession = await locateCrossSiteFocusedFrame(debuggee, frameSessions);
    if (crossSiteSession) {
      return debuggee.sendCommand(method, { ...params }, crossSiteSession);
    }
  }
  if (method === "Input.insertText") {
    await wc.insertText(typeof params.text === "string" ? params.text : "");
    return {};
  }
  return sendUnfocusedKeyEvent(wc, debuggee, params);
}
