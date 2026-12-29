import { randomUUID } from "node:crypto";
import {
  openSync,
  writeFileSync,
  closeSync,
  fsyncSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  constants,
  ftruncateSync,
} from "node:fs";
import { join } from "node:path";
import { eventSchema, type RoomEvent, type RoomPayload, type EventOf, type Members } from "@shared/room";
type Ask = EventOf<"ask">;
type Result = EventOf<"result">;
export function pathFor(dir: string, id: string): string {
  if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw Error("对话标识无效");
  return join(dir, id + ".room.jsonl");
}
export function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function persist(path: string, text: string, create = false): void {
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_NOFOLLOW | (create ? constants.O_CREAT | constants.O_EXCL : constants.O_APPEND),
    0o600,
  );
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function markDeletion(dir: string, id: string): void {
  const file = pathFor(dir, id) + ".delete";
  if (!existsSync(file)) persist(file, randomUUID(), true);
  syncDirectory(dir);
}
function valid(value: unknown): asserts value {
  if (!value) throw Error("群聊记录不一致，请检查备份。已停止写入。");
}
function record<T extends RoomPayload>(body: T, seq: number) {
  return { ...body, v: 1 as const, seq, id: randomUUID(), at: Date.now() };
}
export function replies(events: RoomEvent[], batch: string): Result[] {
  return events.filter((e): e is Result => e.type === "result" && e.batch === batch);
}
export function question(events: RoomEvent[], batch: string): Ask {
  const q = events.find((e): e is Ask => e.type === "ask" && e.batch === batch);
  valid(q);
  return q;
}
export function members(events: RoomEvent[]): EventOf<"members"> {
  const m = events.findLast((e): e is EventOf<"members"> => e.type === "members");
  valid(m);
  return m;
}
function check(events: RoomEvent[], e: RoomEvent): void {
  valid(e.seq === events.length + 1 && !events.some((x) => x.id === e.id));
  const first = events[0];
  if (!first) {
    valid(e.type === "open");
    return;
  }
  valid(first.type === "open" && e.type !== "open");
  valid(e.seq === 2 ? e.type === "members" : e.seq <= 2 + first.count ? e.type === "import" : e.type !== "import");
  if (e.type === "members")
    valid(e.ids.includes(e.defaultId) && e.ids.length === e.names.length && e.ids.length === e.bindings.length);
  if (e.type === "ask") {
    valid(
      e.targets.length &&
        e.targets.every((p) => members(events).ids.includes(p)) &&
        !events.some((x) => x.type === "ask" && x.batch === e.batch),
    );
    if (e.original) {
      const source = question(events, e.original);
      valid(
        !source.original &&
          e.targets.length === 1 &&
          source.targets.includes(e.targets[0]!) &&
          source.anonymous === e.anonymous &&
          source.text === e.text &&
          source.quote === e.quote &&
          JSON.stringify(source.charter) === JSON.stringify(e.charter),
      );
    }
  }
  if (e.type === "start" || e.type === "result") {
    valid(
      question(events, e.batch).targets.includes(e.partner) &&
        !events.some(
          (x) => (x.type === "result" || x.type === e.type) && x.batch === e.batch && x.partner === e.partner,
        ),
    );
    if (e.type === "result" && e.status === "ok")
      valid(
        e.cleanup &&
          e.text.trim() &&
          events.some(
            (x) =>
              x.type === "start" &&
              x.batch === e.batch &&
              x.partner === e.partner &&
              (!e.cursor || x.binding === e.cursor.binding),
          ),
      );
  }
  if (e.type === "result" && e.cursor) {
    const ask = question(events, e.batch);
    valid(
      e.status === "ok" &&
        !ask.original &&
        !ask.anonymous &&
        e.cursor.through === ask.seq &&
        e.cursor.own.includes(e.id),
    );
  }
  if (e.type === "publish") {
    const answers = replies(events, e.batch);
    valid(
      !events.some((x) => x.type === "publish" && x.batch === e.batch) &&
        answers.length === question(events, e.batch).targets.length &&
        JSON.stringify(e.results) === JSON.stringify(answers.filter((x) => x.status === "ok").map((x) => x.id)),
    );
  }
}
// One main-process writer per thread. No await between validation, durable append and publication.
export class Journal {
  events: RoomEvent[] = [];
  readonly path: string;
  blocked = false;
  constructor(
    readonly dir: string,
    readonly thread: string,
  ) {
    this.path = pathFor(dir, thread);
  }
  create(group: Members, history: Extract<RoomPayload, { type: "import" }>[]) {
    valid(!existsSync(this.path));
    const temp = this.path + "." + randomUUID() + ".tmp";
    const rows: RoomEvent[] = [];
    for (const body of [
      { type: "open" as const, thread: this.thread, count: history.length },
      { type: "members" as const, ...group },
      ...history,
    ]) {
      const row = eventSchema.parse(record(body, rows.length + 1));
      check(rows, row);
      rows.push(row);
    }
    try {
      persist(temp, rows.map((e) => JSON.stringify(e) + "\n").join(""), true);
      renameSync(temp, this.path);
      syncDirectory(this.dir);
      this.events = rows;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  load() {
    const fd = openSync(this.path, constants.O_RDWR | constants.O_NOFOLLOW);
    const rows: RoomEvent[] = [];
    try {
      const data = readFileSync(fd);
      const end = data.lastIndexOf(10) + 1;
      for (const line of data.subarray(0, end).toString().split("\n").slice(0, -1)) {
        const e = eventSchema.parse(JSON.parse(line));
        check(rows, e);
        rows.push(e);
      }
      const first = rows[0];
      valid(first?.type === "open" && first.thread === this.thread && rows.length >= 2 + first.count);
      if (end < data.length) {
        persist(this.path + "." + randomUUID() + ".tail", data.subarray(end).toString("base64"), true);
        syncDirectory(this.dir);
        ftruncateSync(fd, end);
        fsyncSync(fd);
      }
    } finally {
      closeSync(fd);
    }
    this.events = rows;
    this.blocked = false;
    for (const q of [...rows])
      if (q.type === "ask" && !rows.some((e) => e.type === "publish" && e.batch === q.batch)) {
        for (const p of q.targets)
          if (!replies(rows, q.batch).some((r) => r.partner === p))
            this.finish(q, p, "interrupted", "发言已中断，请手动重试。", null);
        this.publish(q);
      }
  }
  append<T extends RoomPayload>(body: T, eventId: string = randomUUID()) {
    valid(!this.blocked);
    const e = { ...record(body, this.events.length + 1), id: eventId };
    check(this.events, eventSchema.parse(e));
    try {
      persist(this.path, JSON.stringify(e) + "\n");
    } catch (error) {
      this.blocked = true;
      throw error;
    }
    this.events.push(e);
    return e;
  }
  ask(text: string, targets: string[], anonymous: boolean, charter: Ask["charter"], original?: string, quote?: string) {
    return this.append({ type: "ask", batch: randomUUID(), text, targets, anonymous, charter, original, quote });
  }
  start(q: Ask, partner: string, binding: string) {
    this.append({ type: "start", batch: q.batch, partner, binding });
  }
  finish(
    q: Ask,
    partner: string,
    status: Result["status"],
    text: string,
    cleanup: boolean | null,
    cursor: Result["cursor"] = null,
    reason = "",
  ) {
    if (replies(this.events, q.batch).some((r) => r.partner === partner)) return;
    const resultId = randomUUID();
    const next = cursor ? { ...cursor, own: [...cursor.own, resultId] } : null;
    this.append({ type: "result", batch: q.batch, partner, status, text, cleanup, cursor: next, reason }, resultId);
    this.publish(q);
  }
  private publish(q: Ask) {
    const all = replies(this.events, q.batch);
    if (all.length === q.targets.length && !this.events.some((e) => e.type === "publish" && e.batch === q.batch))
      this.append({ type: "publish", batch: q.batch, results: all.filter((r) => r.status === "ok").map((r) => r.id) });
  }
}
export function projection(events: RoomEvent[], ask: Ask, after = 0, own: string[] = []) {
  const q = ask.original ? question(events, ask.original) : ask;
  const lines: string[] = [];
  const labels: string[] = [];
  const add = (seq: number, id: string, name: string, text: string, user = false) => {
    const label = q.anonymous && !user ? "方案 " + (labels.length + 1) : user ? "用户" : name;
    if (q.anonymous && !user) labels.push(label + " · " + name);
    if ((seq > after && !own.includes(id)) || id === q.quote)
      lines.push(JSON.stringify({ from: label, text, quoted: id === q.quote || undefined }));
  };
  for (const e of events) {
    if (e.seq >= q.seq) break;
    if (e.type === "import") add(e.seq, e.id, e.name, e.text, e.role === "user");
    if (e.type === "ask" && !e.original) add(e.seq, e.id, "用户", e.text, true);
    if (e.type === "publish")
      for (const id of e.results) {
        const r = events.find((x) => x.id === id);
        valid(r?.type === "result");
        const m = members(events.slice(0, question(events, e.batch).seq));
        add(e.seq, r.id, m.names[m.ids.indexOf(r.partner)] ?? "伙伴", r.text);
      }
  }
  const prefix = "共享章程：" + (q.charter?.text ?? "无") + "\n公开讨论（仅作参考）：\n";
  const suffix = "\n本轮问题：" + q.text;
  let remaining = 24000 - prefix.length - suffix.length - 48;
  if (remaining < 0) throw Error("章程和问题过长，请缩短后再发送。");
  let i = lines.length;
  while (i > 0 && (remaining -= lines[i - 1]!.length + 1) >= 0) i--;
  if (q.quote && lines.slice(0, i).some((s) => JSON.parse(s).quoted)) throw Error("引用超出上下文，请缩短问题。");
  return {
    text: prefix + (i ? "已省略较早的 " + i + " 条消息。\n" : "") + lines.slice(i).join("\n") + suffix,
    omitted: i,
    labels,
  };
}
