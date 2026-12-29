import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { launchRealModelApp, realModelKey } from "./harness/realModelApp";

test.skipIf(!realModelKey())("S7 overview changes with the same workspace and static prefix", async () => {
  const app = await launchRealModelApp({ label: "s7-cache", mirrorAgentConfiguration: false, writableRoots: [d => d.workspace] });
  try {
    const measurements = [];
    for (const label of ["first", "second", "third"]) {
      const { id } = await app.createThread({ title: label });
      await app.bridge(`chat.updateThread(${JSON.stringify(id)}, {workspacePath: ${JSON.stringify(app.dirs.workspace)}})`);
      const turn = await app.runTurn({ label, threadId: id, prompt: "只回复四个字：收到消息" });
      expect(turn.status).toBe("completed");
      expect(turn.finalReply).toContain("收到消息");
      const rows = readFileSync(join(app.dirs.artifacts, label + ".session.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line) as {
          customType?: string; content?: string;
          message?: { role: string; sections?: Record<string, string>; toolsAdded?: unknown; usage?: { cacheRead?: number } };
        });
      const system = rows.find(row => row.message?.role === "system")?.message;
      const overview = rows.find(row => row.customType === "jinn:runtime-overview")?.content;
      const usage = rows.find(row => row.message?.role === "assistant")?.message?.usage;
      const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
      const sections = Object.entries(system?.sections ?? {});
      const directory = sections.findIndex(([name]) => name === "capabilities");
      const project = sections.findIndex(([name]) => name === "project");
      const task = sections.findIndex(([name]) => name === "task");
      expect(directory).toBeGreaterThanOrEqual(0);
      expect(project).toBeGreaterThan(directory);
      if (label !== "first") expect(task).toBeGreaterThan(project);
      expect(JSON.stringify(sections)).not.toContain("近 3 天活跃对话：");
      measurements.push({
        label, sections: digest(sections), prefix: digest(sections.slice(0, project)), tools: digest(system?.toolsAdded),
        overview, cacheRead: usage?.cacheRead ?? null, input: turn.usage.input,
      });
      writeFileSync(join(app.dirs.artifacts, "cache.json"), JSON.stringify(measurements, null, 2));
    }
    expect(measurements.every(item => item.overview && item.cacheRead !== null)).toBe(true);
    expect(new Set(measurements.map(item => item.overview)).size).toBe(3);
    expect(new Set(measurements.map(item => item.sections)).size).toBe(3);
    expect(new Set(measurements.map(item => item.prefix)).size).toBe(1);
    expect(new Set(measurements.map(item => item.tools)).size).toBe(1);
    expect(measurements.slice(1).some(item => (item.cacheRead ?? 0) > 0)).toBe(true);
  } finally {
    await app.close();
  }
});
