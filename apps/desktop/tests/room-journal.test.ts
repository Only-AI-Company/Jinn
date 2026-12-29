import { it, expect, afterEach, afterAll } from "vitest";
import { writeFileSync, readFileSync, mkdtempSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal, projection } from "../src/main/room/journal";
const dir = mkdtempSync(join(tmpdir(), "jinn-rooms-"));
afterAll(() => rmSync(dir, { force: true, recursive: true }));
afterEach(() => rmSync(join(dir, "t.room.jsonl"), { force: true }));
const members = { bindings: ["a", "b", "c"], ids: ["a", "b", "c"], names: ["Alex", "Bob", "C"], defaultId: "a" };
function start() {
  const j = new Journal(dir, "t");
  j.create(members, []);
  const q = j.ask("first", ["a", "b"], false, null);
  j.start(q, "a", "bind");
  j.finish(q, "a", "ok", "answer", true);
  return { j, q };
}
it("迟到发布按公开序号读取，重试冻结视野，匿名不带名字", () => {
  const { j, q } = start();
  const next = j.ask("second", ["c"], false, null);
  expect(projection(j.events, next).text).not.toContain("answer");
  j.finish(q, "b", "cancelled", "partial", true);
  expect(projection(j.events, next).text).not.toContain("answer");
  const last = j.ask("third", ["b"], true, null);
  expect(projection(j.events, last).text).toContain("answer");
  expect(projection(j.events, last).text).not.toMatch(/Alex|partial/);
  expect(projection(j.events, last, next.seq).text).toContain("answer");
});
it("断尾后重启只补中断和发布，不重放调用", () => {
  start();
  appendFileSync(join(dir, "t.room.jsonl"), '{"v":');
  const j = new Journal(dir, "t");
  j.load();
  expect(j.events.at(-1)?.type).toBe("publish");
  expect(j.events.filter((e) => e.type === "start")).toHaveLength(1);
  const k = new Journal(dir, "t");
  k.load();
  expect(k.events).toEqual(j.events);
});
it("跨重启校验协议，拒绝正文损坏与不合法的发布引用", () => {
  const { j, q } = start();
  expect(() => j.finish(q, "b", "ok", "bad", true)).toThrow();
  j.finish(q, "b", "failed", "oops", true);
  const bad = j.events
    .map((e) => JSON.stringify(e.type === "publish" ? { ...e, results: ["bogus"] } : e) + "\n")
    .join("");
  writeFileSync(j.path, bad);
  expect(() => new Journal(dir, "t").load()).toThrow();
  expect(readFileSync(j.path, "utf8")).toBe(bad);
});
it("仅有效回答公开，重复结束不覆盖，重试不带后来的问题", () => {
  const { j, q } = start();
  j.finish(q, "a", "failed", "late", null);
  j.finish(q, "b", "cancelled", "cancel", true);
  j.ask("future", ["a"], false, null);
  const retry = j.ask("first", ["b"], false, null, q.batch);
  expect(projection(j.events, retry).text).not.toMatch(/future|answer|late|cancel/);
  j.start(retry, "b", "bind");
  j.finish(retry, "b", "ok", "new answer", true);
  const last = j.ask("final", ["c"], false, null);
  expect(projection(j.events, last).text).toContain("new answer");
  expect(projection(j.events, last).text).not.toMatch(/late|cancel/);
});
it("结果落盘后缺少发布时只补发布，不丢结果", () => {
  const { j, q } = start();
  j.finish(q, "b", "failed", "failed", true);
  writeFileSync(
    j.path,
    j.events
      .slice(0, -1)
      .map((e) => JSON.stringify(e) + "\n")
      .join(""),
  );
  const restored = new Journal(dir, "t");
  restored.load();
  expect(restored.events.at(-1)).toMatchObject({
    type: "publish",
    results: j.events.filter((e) => e.type === "result" && e.status === "ok").map((e) => e.id),
  });
});
it("裁剪记录省略条目并保留完整问题", () => {
  const { j } = start();
  j.ask("旧".repeat(20000), ["c"], false, null);
  const q = j.ask("新".repeat(6000), ["c"], false, null);
  const v = projection(j.events, q);
  expect(v.omitted).toBeGreaterThan(0);
  expect(v.text.length).toBeLessThanOrEqual(24000);
  expect(v.text.endsWith(q.text)).toBe(true);
});

import { previous } from "../src/main/room/runner";

it("续接只使用本轮提问之前已公开的同伴会话", () => {
  const j = new Journal(dir, "t");
  j.create(members, []);
  const q = j.ask("first", ["a", "b"], false, null);
  j.start(q, "a", "bind");
  j.finish(q, "a", "ok", "answer", true, { binding: "bind", session: "external", through: q.seq, own: [] });
  const second = j.ask("second", ["a"], false, null);
  expect(previous(j, second, "a", "bind")).toBeNull();
  j.finish(q, "b", "cancelled", "", true);
  expect(previous(j, second, "a", "bind")).toBeNull();
  const third = j.ask("third", ["a"], false, null);
  expect(previous(j, third, "a", "bind")?.session).toBe("external");
});
