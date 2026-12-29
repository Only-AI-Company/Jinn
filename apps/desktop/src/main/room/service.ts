import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { roomRequest, type RoomRequest, type RoomView, type EventOf } from "@shared/room";
import type { PiSessionHost } from "../pi/sessionHost";
import type { PartnerManager } from "../partners/partnerManager";
import type { GoalService } from "../domain/goalService";
import { SessionOpQueue } from "../domain/sessionOpQueue";
import { charter, digest } from "./charter";
import { Journal, pathFor, markDeletion, syncDirectory, members, question, projection, replies } from "./journal";
import { RoomRunner } from "./runner";

type Active = { batch: string; controller: AbortController; done: Promise<void> };
export class RoomService {
  private readonly queue = new SessionOpQueue();
  private readonly rooms = new Map<string, Journal>();
  private readonly active = new Map<string, Map<string, Active>>();
  private readonly upgrading = new Set<string>();
  private readonly dir: string;
  constructor(
    private runner: RoomRunner,
    private host: PiSessionHost,
    private partners: PartnerManager,
    private goals: GoalService,
    private channel: (id: string) => boolean,
    private changed: (id: string, seq: number) => void,
  ) {
    this.dir = runner.ctx.paths.sessionsDir;
  }
  exists(id: string): boolean {
    return existsSync(pathFor(this.dir, id));
  }
  blocked(id: string): boolean {
    return this.upgrading.has(id) || this.exists(id) || existsSync(pathFor(this.dir, id) + ".delete");
  }
  async recover() {
    for (const name of readdirSync(this.dir)) {
      if (/^[\w-]+\.room\.jsonl\.[a-f0-9-]+\.tmp$/.test(name)) rmSync(join(this.dir, name));
      if (/^[\w-]+\.room\.jsonl\.delete$/.test(name))
        await this.remove(name.split(".")[0]!, () => this.host.deleteThread(name.split(".")[0]!));
    }
  }
  async drainAll(): Promise<void> {
    await Promise.all([...this.active.keys()].map((id) => this.drain(id)));
  }
  async drain(id: string) {
    const active = [...(this.active.get(id)?.values() ?? [])];
    active.forEach((r) => r.controller.abort());
    await Promise.all(active.map((r) => r.done));
  }
  async remove(id: string, remove: () => Promise<boolean>) {
    return this.queue.enqueue(id, async () => {
      const file = pathFor(this.dir, id);
      if (!this.exists(id) && !existsSync(file + ".delete")) return remove();
      markDeletion(this.dir, id);
      await this.drain(id);
      this.partners.deleteDirectChat(id);
      rmSync(file, { force: true });
      this.rooms.delete(id);
      this.active.delete(id);
      const result = await remove();
      if (await this.runner.ctx.repos.getThread(id)) throw Error("删除未完成，请重试。");
      for (const name of readdirSync(this.dir))
        if (name.startsWith(id + ".room.jsonl.") && name.endsWith(".tail")) rmSync(join(this.dir, name));
      rmSync(file + ".delete");
      syncDirectory(this.dir);
      return result;
    });
  }
  update<T>(id: string, archiving: boolean, update: () => Promise<T>): Promise<T> {
    return this.queue.enqueue(id, async () => {
      if (existsSync(pathFor(this.dir, id) + ".delete")) throw Error("对话正在删除");
      if (archiving) await this.drain(id);
      return update();
    });
  }
  async request(id: string, raw: unknown): Promise<RoomView> {
    if (typeof id !== "string" || !roomRequest.safeParse(raw).success)
      throw Error("群聊请求无效，请核对后重试。记录未改变。");
    return this.queue.enqueue(id, () => this.handle(id, roomRequest.parse(raw)));
  }
  private async handle(id: string, input: RoomRequest): Promise<RoomView> {
    const { repos, configStore, redact } = this.runner.ctx;
    const thread = await repos.getThread(id);
    if (
      !thread ||
      thread.systemKind ||
      thread.rhythmId ||
      this.channel(id) ||
      existsSync(pathFor(this.dir, id) + ".delete")
    )
      throw Error("该对话无法使用群聊。请返回普通对话，记录仍保留。");
    if (input.action !== "load" && thread.state === "archived") throw Error("请先恢复对话。历史仍保留。");
    const goal = thread.goalId ? await this.goals.getGoal(thread.goalId) : null;
    const shared = goal ? charter(goal) : null;
    const options = configStore.listPartners().map((p) => {
      let disabled = "";
      try {
        this.runner.partner(p.id);
      } catch {
        disabled = "已停用或无法确认只读权限";
      }
      return { id: p.id, name: p.name, external: p.runtime !== "pi-session", disabled };
    });
    const view: RoomView = {
      events: [],
      options,
      goal: shared
        ? {
            digest: shared.digest,
            title: shared.content.title,
            objective: shared.content.objective,
            boundaries: shared.content.boundaries,
            successCriteria: shared.content.successCriteria,
          }
        : undefined,
    };
    if (input.action === "load" && !this.exists(id)) return view;
    let j = this.rooms.get(id);
    if (input.action === "upgrade" || input.action === "members") {
      if (!input.ids.includes(input.defaultId) || input.ids.length > 32) throw Error("请选择默认应答者");
      const group = {
        ids: input.ids,
        bindings: input.ids.map((p) => digest(this.runner.partner(p))),
        defaultId: input.defaultId,
        names: input.ids.map((p) => this.runner.partner(p).name),
      };
      if (input.action === "upgrade") {
        if (this.exists(id) || !group.ids.includes(thread.partnerId) || group.ids.length < 2)
          throw Error("请保留原伙伴并至少邀请一位伙伴。");
        this.upgrading.add(id);
        try {
          if (this.partners.directRunning(id)) {
            this.partners.stopDirectChat(id);
            throw Error("已请求停止外部伙伴，请等待结束后再邀请。原对话仍保留。");
          }
          if (this.host.isTurnRunning(id)) await this.host.stop(id);
          for (let i = 0; i < 100 && this.host.directBusy(id); i++) await delay(50);
          if (this.host.directBusy(id) || this.partners.directRunning(id)) throw Error("原对话还未结束，请稍后再试。");
          const history =
            (await this.partners.loadDirectChatMessages(id)) ?? (await this.host.loadThreadMessages(id, true));
          j = new Journal(this.dir, id);
          j.create(
            group,
            await Promise.all(
              history.map(async (m) => ({
                type: "import" as const,
                source: m.id,
                role: m.role,
                name: await redact!(m.authorName),
                text: await redact!(m.text),
                refs: [...(m.citationRefs ?? []), ...(m.resources?.map((r) => r.id) ?? [])],
              })),
            ),
          );
          this.rooms.set(id, j);
          this.host.invalidateThreadSession(id);
        } finally {
          this.upgrading.delete(id);
        }
      }
    }
    if (!this.exists(id)) throw Error("请先邀请伙伴。");
    if (!j || j.blocked) {
      if (this.active.get(id)?.size) throw Error("保存失败，请等待停止后重新加载。");
      j = new Journal(this.dir, id);
      j.load();
      this.rooms.set(id, j);
    }
    const journal = j;
    const running = this.active.get(id) ?? new Map<string, Active>();
    this.active.set(id, running);
    const notify = () => this.changed(id, journal.events.length);
    const group = members(j.events);
    group.ids.forEach((id, index) => {
      if (!options.some((p) => p.id === id)) {
        options.push({ id, name: group.names[index] ?? "原成员", disabled: "已移除，点击取消选择", external: false });
      }
    });
    if (input.action === "members") {
      if (running.size) throw Error("请等待发言结束后再调整成员。");
      j.append({
        type: "members",
        ids: input.ids,
        bindings: input.ids.map((p) => digest(this.runner.partner(p))),
        names: input.ids.map((p) => this.runner.partner(p).name),
        defaultId: input.defaultId,
      });
    }
    if (input.action === "stop") {
      const q = question(j.events, input.batch);
      for (const p of q.targets)
        if (!input.partner || p === input.partner) {
          const r = running.get(p);
          if (r?.batch === q.batch) r.controller.abort();
        }
    }
    if (input.action === "preview") {
      const project = projection(j.events, question(j.events, input.batch));
      view.preview =
        project.text + (project.labels.length ? "\n\n仅你可见的来源对照\n" + project.labels.join("\n") : "");
    }
    const published = (key: string) => journal.events.some((e) => e.type === "publish" && e.results.includes(key));
    if (input.action === "goal") {
      if (!published(input.result) || !goal || !shared || input.digest !== shared.digest)
        throw Error("章程已变化，请核对最新内容。草稿仍保留。");
      await this.goals.writeRoomConclusion(goal, input);
    }
    if (input.action === "send" || input.action === "retry") {
      let q: EventOf<"ask">;
      const targets =
        input.action === "send" ? (input.targets.length ? input.targets : [group.defaultId]) : [input.partner];
      for (const p of targets) {
        if (!group.ids.includes(p) || running.has(p)) throw Error("伙伴不在群聊中或正在发言，请重新选择。草稿已保留。");
        if (group.bindings[group.ids.indexOf(p)] !== digest(this.runner.partner(p)))
          throw Error("伙伴配置已变化，请重新确认成员。消息未发送。");
      }
      if (input.action === "send") {
        if (input.quote && !published(input.quote)) throw Error("只能引用已公开回答。");
        const text = await redact!(input.text);
        const snapshot = shared ? { digest: shared.digest, text: await redact!(JSON.stringify(shared.content)) } : null;
        if (text.length + (snapshot?.text.length ?? 0) > 23800) throw Error("章程和问题过长，请缩短后再发。");
        q = j.ask(text, targets, input.anonymous, snapshot, undefined, input.quote);
      } else {
        const old = question(j.events, input.batch);
        const original = old.original ?? old.batch;
        const last = j.events.findLast(
          (e) =>
            e.type === "ask" && (e.batch === original || e.original === original) && e.targets.includes(input.partner),
        );
        if (
          last !== old ||
          !j.events.some((e) => e.type === "publish" && e.batch === old.batch) ||
          !replies(j.events, old.batch).some((e) => e.partner === input.partner && e.status !== "ok")
        )
          throw Error("只能重试已结束的失败发言。");
        const oldGroup = members(j.events.slice(0, question(j.events, original).seq));
        if (oldGroup.bindings[oldGroup.ids.indexOf(input.partner)] !== group.bindings[group.ids.indexOf(input.partner)])
          throw Error("伙伴来源已改变，请重新提问。原回答仍保留。");
        q = j.ask(old.text, targets, old.anonymous, old.charter, original, old.quote);
      }
      for (const p of targets) {
        const controller = new AbortController();
        const done = this.runner
          .run(j, q, p, controller, notify)
          .catch((error) => {
            journal.blocked = true;
            for (const a of running.values()) a.controller.abort();
            console.warn("群聊记录写入失败", error instanceof Error ? error.name : "error");
          })
          .finally(() => {
            running.delete(p);
            notify();
          });
        running.set(p, { batch: q.batch, controller, done });
      }
    }
    if (input.action !== "load" && input.action !== "preview") notify();
    view.events = j.events.map((e) => (e.type === "result" ? { ...e, cursor: null } : e));
    return view;
  }
}
