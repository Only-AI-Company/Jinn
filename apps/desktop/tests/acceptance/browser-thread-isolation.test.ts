import { readFileSync } from "node:fs";
import { join } from "node:path";
import { browserSessionKey } from "../../src/main/browser/browserRuntime";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { expect, test } from "vitest";
import { addCustomProviderThroughSettings, toolNames, toolReceipt, wireText } from "./harness/flows";
import { finish, launchApp } from "./harness/launchApp";

test.each(["chrome-profile", "electron-legacy"])("%s 两个真实对话同时操作同一身份，页面、写入和标签关闭互不影响", async runtime => {
  const waiting = new Map<string, ServerResponse>();
  let overlap = false;
  const server = createServer((req, res) => {
    const key = req.url?.slice(1);
    if (key !== "Alpha" && key !== "Beta") return res.writeHead(404).end();
    waiting.set(key, res);
    // A serialized implementation cannot pass this barrier.
    if (waiting.size === 2) overlap = true;
    const respond = () => {
      if (res.writableEnded) return;
      res.setHeader("Content-Type", "text/html");
      res.end(`<title>private-${key}</title><script>localStorage.draft="${key}";history.replaceState(null,"","/same")</script>
        <button onclick="document.querySelector('p').textContent='written-'+localStorage.draft">Write</button><p>private-${key}</p>`);
    };
    const timer = setInterval(() => { if (overlap) respond(); }, 30);
    const deadline = setTimeout(respond, 6000);
    res.once("close", () => { waiting.delete(key); clearInterval(timer); clearTimeout(deadline); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing site address");
  const app = await launchApp({ env: { JINN_BROWSER_RUNTIME: runtime } });
  try {
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    const keys = ["Alpha", "Beta"] as const;
    const threads = await Promise.all(keys.map(key => app.bridge<{ id: string }>(
      `chat.createThread(${JSON.stringify({ title: key, workspacePath: app.dirs.workspace })})`,
    )));
    const finished = new Set<string>();
    const steps = { Alpha: 0, Beta: 0 };
    app.model.clear().whenEmpty(request => {
      const messages = request.messages as { role: string; content: unknown }[];
      const key = keys.find(k => messages.some(m => m.role === "user" && wireText(m.content).includes(`probe-${k}`)));
      if (!key) throw Error("Missing conversation marker");
      const plan: [string, Record<string, unknown>][] = [
        ["navigate", { url: `http://127.0.0.1:${address.port}/${key}` }],
        ["snapshot", {}],
        ["click", { target: "button", element: "Write", intent: "edit" }],
        ["tabs", { action: "new" }],
        ["tabs", { action: "select", index: 0 }],
        ["tabs", { action: "close", index: 1 }],
        ["snapshot", { filename: "same.md" }],
        ["snapshot", {}],
      ];
      const step = steps[key];
      const entry = plan[step];
      if (!entry) { finished.add(key); return { text: "done" }; }
      const tool = "mcp__browser__browser_" + entry[0];
      if (!toolNames(app.model, request).includes(tool)) {
        return { toolCalls: [[key + "-search-" + step, "tool_search", { query: tool }]] };
      }
      steps[key]++;
      return { toolCalls: [[key + step, tool, entry[1]]] };
    });
    await Promise.all(threads.map((thread, i) => app.bridge(
      `chat.sendMessage(${JSON.stringify({ threadId: thread.id, text: "probe-" + keys[i] })})`,
    )));
    await expect.poll(() => finished.size, { timeout: 30000 }).toBe(2);
    expect(overlap).toBe(true);
    const { tabs } = await app.bridge<{ tabs: Record<string, { threadId?: string; title: string; profileId: string }> }>("browser.getLiveState()");
    for (const [i, key] of keys.entries()) {
      const receipts = Array.from({ length: 8 }, (_, n) => toolReceipt(app.model, key + n, 0));
      expect(receipts.join("\n")).not.toContain("### Error");
      expect(receipts.join("\n")).not.toContain("private-" + keys[1-i]);
      expect(receipts[7]).toContain("written-" + key);
      const scope = browserSessionKey("default", threads[i]!.id);
      const relativePath = join("profile-" + encodeURIComponent(scope), "same.md");
      expect(receipts[6]).toContain(relativePath);
      const path = receipts[6]!.match(/\/[^"()\n]*?same\.md/u)?.[0];
      expect(readFileSync(path!, "utf8")).toContain("written-" + key);
      expect(Object.values(tabs).filter(t => t.threadId === threads[i]!.id)).toMatchObject([{ title: "private-" + key, profileId: "default" }]);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await finish(app);
  }
}, 75000);
