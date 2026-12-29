import type { CdpConnection } from "./cdp";

/**
 * How a test points at something on screen. Everything is matched against what a person can see or
 * hear read out — the accessible name, the placeholder, the visible text — never at implementation
 * details such as class names.
 */
export interface Locator {
  /** The accessible name: `aria-label`, else the element's visible text, else `title`. Exact match. */
  readonly name?: string;
  /** The accessible name contains this (a list row that starts with a name and goes on). */
  readonly nameContains?: string;
  /** `button`, `link`, `textbox`, `checkbox`, `switch`, `tab`, `option`, `menuitem`, `dialog`, `combobox`… (explicit or by tag). */
  readonly role?: string;
  readonly placeholder?: string;
  /** Exact visible text. The smallest element that shows exactly this wins. */
  readonly text?: string;
  /** For what has no name and no text (a list row, a progress line). */
  readonly css?: string;
  /** When several match: which one. Default 0; negative counts from the end. */
  readonly nth?: number;
  /** Only things inside this one (the button of this dialog, not one elsewhere with the same name). */
  readonly within?: Locator;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type El = Element & { innerText?: string };

/** Runs in the page: the elements a locator points at, the ones a person can see. */
const MATCHES = String(function matches(locator: Locator): El[] {
  const squash = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
  const shown = (el: Element): boolean => {
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    // What the element itself computes: `pointer-events` and `visibility` are inherited, so a dialog
    // above a page that was made unclickable still reads as clickable here, as it is for a person.
    const own = window.getComputedStyle(el);
    if (own.visibility === "hidden" || own.pointerEvents === "none") return false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("inert")) return false;
    }
    return true;
  };
  const roleOf = (el: El): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "dialog") return "dialog";
    if (tag === "img") return "img";
    if (tag === "input") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "button" || type === "submit") return "button";
      return "textbox";
    }
    return "";
  };
  const nameOf = (el: El): string => {
    const label = el.getAttribute("aria-label");
    if (label) return squash(label);
    const labelled = el.getAttribute("aria-labelledby");
    if (labelled) {
      const text = labelled.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (squash(text)) return squash(text);
    }
    // A form field is named by its label.
    const labels = (el as HTMLInputElement).labels;
    if (labels && labels.length > 0) {
      const labelled = squash(Array.from(labels).map((label) => label.textContent ?? "").join(" "));
      if (labelled) return labelled;
    }
    const own = squash(el.innerText ?? el.textContent);
    return own || squash(el.getAttribute("title"));
  };

  let candidates: El[];
  if (locator.css) {
    candidates = Array.from(document.querySelectorAll(locator.css)) as El[];
  } else if (locator.placeholder) {
    candidates = Array.from(document.querySelectorAll("[placeholder]")).filter((el) => el.getAttribute("placeholder") === locator.placeholder) as El[];
  } else if (locator.text !== undefined) {
    const wanted = squash(locator.text);
    const same = Array.from(document.querySelectorAll("body *")).filter((el) => squash((el as El).innerText ?? el.textContent) === wanted) as El[];
    // The smallest element showing exactly this text.
    same.sort((a, b) => (a.textContent ?? "").length - (b.textContent ?? "").length);
    candidates = same;
  } else {
    const pool = Array.from(document.querySelectorAll("button,a[href],input,textarea,select,[role],[tabindex],[aria-label],[title]")) as El[];
    candidates = pool.filter(
      (el) => (locator.role === undefined || roleOf(el) === locator.role) && (locator.name === undefined || nameOf(el) === squash(locator.name)) &&
        (locator.nameContains === undefined || nameOf(el).includes(squash(locator.nameContains))),
    );
  }
  return candidates.filter(shown);
});

/** Everything a locator points at, in the page, in document order. */
const ALL = `((locator) => {
  const root = locator.within ? ((inner) => { const found = (${MATCHES})(inner); const index = inner.nth !== undefined && inner.nth < 0 ? found.length + inner.nth : inner.nth ?? 0; return found[index] ?? null; })(locator.within) : null;
  return (${MATCHES})({ ...locator, within: undefined }).filter((el) => !locator.within || (root && root.contains(el)));
})`;

/** The element a locator points at, in the page (an object handle), or null. */
const PICK = `((locator) => { const found = (${ALL})(locator); const index = locator.nth !== undefined && locator.nth < 0 ? found.length + locator.nth : locator.nth ?? 0; return found[index] ?? null; })`;

const OBJECT_GROUP = "acceptance";

/** The app's window as a person uses it: click, type, read, wait, look (screenshots). */
export class AppWindow {
  constructor(
    readonly page: CdpConnection,
    private readonly screenshotOf: (name: string) => Promise<string>,
    private readonly checkModel: () => void,
  ) {}

  /** A handle on the element, in the page. Null when nothing on screen matches. */
  private async handle(locator: Locator): Promise<string | null> {
    const result = await this.page.send<{ result: { objectId?: string } }>("Runtime.evaluate", {
      expression: `${PICK}(${JSON.stringify(locator)})`,
      objectGroup: OBJECT_GROUP,
    });
    return result.result.objectId ?? null;
  }

  private async release(): Promise<void> {
    await this.page.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
  }

  /** How many things on screen match. */
  async count(locator: Locator): Promise<number> {
    this.checkModel();
    return this.page.evaluate<number>(`(${ALL})(${JSON.stringify(locator)}).length`);
  }

  async exists(locator: Locator): Promise<boolean> {
    return (await this.count(locator)) > 0;
  }

  /** Brings the element into view and returns its box, or null when there is no such thing on screen. */
  async box(locator: Locator): Promise<Box | null> {
    // A window that is still animating in is not shown yet; wait for it to settle.
    await this.waitFor(locator, 5_000).catch(() => undefined);
    const handle = await this.handle(locator);
    if (!handle) return null;
    try {
      const box = await this.page.send<{ result: { value: Box } }>("Runtime.callFunctionOn", {
        objectId: handle,
        functionDeclaration: `function () { this.scrollIntoView({ block: "center", inline: "nearest" }); const r = this.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }`,
        returnByValue: true,
      });
      return box.result.value;
    } finally {
      await this.release();
    }
  }

  /** Puts the keyboard focus on the element; throws when it is not on screen. */
  async focus(locator: Locator): Promise<void> {
    await this.waitFor(locator, 5_000);
    const handle = await this.handle(locator);
    if (!handle) throw new Error(`Nothing on screen matches ${describe(locator)}.\nOn screen (the end of it):\n${(await this.text()).slice(-1_200)}`);
    try {
      await this.page.send("Runtime.callFunctionOn", {
        objectId: handle,
        functionDeclaration: 'function () { this.scrollIntoView({ block: "center", inline: "nearest" }); this.focus(); return document.activeElement === this; }',
        returnByValue: true,
      });
    } finally {
      await this.release();
    }
  }

  /** Everything on screen, as text. */
  text(): Promise<string> {
    this.checkModel();
    return this.page.evaluate<string>("document.body ? document.body.innerText : ''");
  }

  /** The text shown by one element. */
  async textOf(locator: Locator): Promise<string | null> {
    return this.page.evaluate<string | null>(`(() => { const el = ${PICK}(${JSON.stringify(locator)}); return el ? (el.innerText ?? el.textContent ?? "").replace(/\\s+/g, " ").trim() : null; })()`);
  }

  /** Waits until the locator is on screen. Throws with what was on screen otherwise. */
  async waitFor(locator: Locator, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((await this.count(locator)) === 0) {
      if (Date.now() >= deadline) throw new Error(`Waited ${timeoutMs} ms for ${describe(locator)}.\nOn screen (the end of it):\n${(await this.text()).slice(-1_200)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Waits until some text on screen contains `needle`. */
  async waitForText(needle: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const text = await this.text();
      if (text.includes(needle)) return;
      if (Date.now() >= deadline) throw new Error(`Waited ${timeoutMs} ms for the text「${needle}」.\nOn screen (the end of it):\n${text.slice(-1_200)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async waitUntilGone(locator: Locator, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((await this.count(locator)) > 0) {
      if (Date.now() >= deadline) throw new Error(`Waited ${timeoutMs} ms for ${describe(locator)} to go away.\nOn screen (the end of it):\n${(await this.text()).slice(-1_200)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Waits until `condition` (an expression evaluated in the page) holds; returns its value. */
  async waitUntil(condition: string, timeoutMs = 15_000): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      this.checkModel();
      const value = await this.page.evaluate<unknown>(condition);
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`Waited ${timeoutMs} ms until ${condition}.\nOn screen (the end of it):\n${(await this.text()).slice(-1_200)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Clicks the middle of the element, the way a pointer does. */
  async click(locator: Locator): Promise<void> {
    // A dialog still animating into place moves under the pointer: settle first, then make sure the
    // pointer really lands on this element and not on something drawn over it.
    let covering: string | null = "nothing";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const box = await this.box(locator);
      if (!box) break;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      covering = await this.page.evaluate<string | null>(
        `(() => { const el = ${PICK}(${JSON.stringify(locator)}); const top = document.elementFromPoint(${x}, ${y}); if (!el || !top) return "nothing"; if (el === top || el.contains(top) || top.contains(el)) return null; return top.tagName.toLowerCase() + ((top.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 60)); })()`,
      );
      if (!covering) {
        await this.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
        await this.page.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        await this.page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (covering) throw new Error(`${describe(locator)} is covered by something else (on top: ${covering}).\nOn screen:\n${(await this.text()).slice(-600)}`);
    throw new Error(`Nothing on screen matches ${describe(locator)}.\nOn screen (the end of it):\n${(await this.text()).slice(-1_200)}`);
  }

  /** Waits for the element and clicks it. */
  async clickWhenVisible(locator: Locator, timeoutMs = 15_000): Promise<void> {
    await this.waitFor(locator, timeoutMs);
    await this.click(locator);
  }

  /** Moves the pointer over the element (what brings out actions shown only on hover). */
  async hover(locator: Locator): Promise<void> {
    const box = await this.box(locator);
    if (!box) throw new Error(`Nothing on screen matches ${describe(locator)}.`);
    await this.page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x + box.width / 2, y: box.y + box.height / 2, button: "none" });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  /**
   * Chooses files for a file input, the way the open-file dialog does. The input itself is usually
   * kept out of sight, so it is looked up by `css`, `name` or `placeholder` without being shown.
   */
  async setFiles(locator: Locator, files: readonly string[]): Promise<void> {
    const query = locator.css
      ? locator.css
      : locator.name
        ? `[aria-label=${JSON.stringify(locator.name)}]`
        : `[placeholder=${JSON.stringify(locator.placeholder ?? "")}]`;
    const { root } = await this.page.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeId } = await this.page.send<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector: query });
    if (!nodeId) throw new Error(`Nothing matches ${describe(locator)}.`);
    await this.page.send("DOM.setFileInputFiles", { files: [...files], nodeId });
  }

  /** Types into the element with real input events, the way an input method commits text. */
  async type(locator: Locator, text: string): Promise<void> {
    await this.focus(locator);
    await this.page.send("Input.insertText", { text });
  }

  /** Replaces what the element holds with `text`. */
  async fill(locator: Locator, text: string): Promise<void> {
    await this.focus(locator);
    // Select everything that is there, as ⌘A would; the text then takes its place.
    await this.page.evaluate<string>(`(() => { const el = ${PICK}(${JSON.stringify(locator)}); if (!el) return "missing"; el.select(); return "selected"; })()`);
    await this.page.send("Input.insertText", { text });
  }

  /** Presses one key: `Enter`, `Escape`, `ArrowDown`… `modifiers`: 4 = Command. */
  async press(key: string, modifiers = 0): Promise<void> {
    const codes: Record<string, { code: string; keyCode: number; text?: string }> = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Escape: { code: "Escape", keyCode: 27 },
      ArrowDown: { code: "ArrowDown", keyCode: 40 },
      ArrowUp: { code: "ArrowUp", keyCode: 38 },
      Backspace: { code: "Backspace", keyCode: 8 },
      Tab: { code: "Tab", keyCode: 9 },
      a: { code: "KeyA", keyCode: 65 },
    };
    const known = codes[key];
    if (!known) throw new Error(`press: unknown key ${key}`);
    await this.page.send("Input.dispatchKeyEvent", { type: "keyDown", key, code: known.code, modifiers, windowsVirtualKeyCode: known.keyCode, text: known.text });
    await this.page.send("Input.dispatchKeyEvent", { type: "keyUp", key, code: known.code, modifiers, windowsVirtualKeyCode: known.keyCode });
  }

  /** Types into whatever has the keyboard focus (a terminal, an editor that is not an input). */
  async typeIntoFocused(text: string): Promise<void> {
    for (const char of text) {
      await this.page.send("Input.dispatchKeyEvent", { type: "keyDown", key: char, text: char, unmodifiedText: char });
      await this.page.send("Input.dispatchKeyEvent", { type: "keyUp", key: char });
    }
  }

  /** Saves a picture of the window and returns where it was saved. */
  screenshot(name: string): Promise<string> {
    return this.screenshotOf(name);
  }

  /** What the page reported as errors so far (uncaught exceptions, console errors, failed loads). */
  errors(): string[] {
    const messages: string[] = [];
    for (const event of this.page.events) {
      const params = (event.params ?? {}) as Record<string, unknown>;
      if (event.method === "Runtime.exceptionThrown") {
        const details = params.exceptionDetails as { exception?: { description?: string }; text?: string };
        messages.push(String(details.exception?.description ?? details.text ?? "exception").slice(0, 400));
      } else if (event.method === "Runtime.consoleAPICalled" && params.type === "error") {
        messages.push(String(JSON.stringify(params.args ?? "console.error")).slice(0, 400));
      } else if (event.method === "Log.entryAdded" && (params.entry as { level?: string } | undefined)?.level === "error") {
        messages.push(String((params.entry as { text?: string }).text ?? "log error").slice(0, 400));
      }
    }
    return messages;
  }
}

function describe(locator: Locator): string {
  return Object.entries(locator)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(" ");
}
