import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { AcpKeychainDeniedError } from "../src/main/partners/acpClient";
import { RoomRunner, roomFailureMessage } from "../src/main/room/runner";
import { RoomService } from "../src/main/room/service";
import { GoalService } from "../src/main/domain/goalService";
import { DomainChanges } from "../src/main/domain/domainChanges";
import { PoolAdmissionGate } from "../src/main/domain/admissionGates";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { PartnerRuntimeRegistry, roomPartner } from "../src/main/partners/runtimeRegistry";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";
import { ACP_RUNTIME_PRESETS, CLI_RUNTIME_PRESETS } from "../src/shared/runtimePresets";
import { bootLiveHost } from "./helpers/liveHost";

const cases = [
  ...ACP_RUNTIME_PRESETS.filter(p => ["agy-acp", "claude-code-acp", "codex-acp"].includes(p.id))
    .map(p => ({ runtime: "acp" as const, preset: p })),
  ...CLI_RUNTIME_PRESETS.filter(p => ["codex-cli", "claude-cli"].includes(p.id)).map(p => ({ runtime: "cli" as const, preset: p })),
];

// Explicit opt-in only. Real partner logins, synthetic messages and a disposable, empty directory.
test.skipIf(process.env.JINN_ROOM_ONLINE !== "1").each(cases)("$preset.id online", async ({ runtime, preset }) => {
  const partner = roomPartner({
    id: preset.id, name: preset.id, role: "worker", runtime, enabled: true, description: "",
    defaultCwd: null, model: null, promptFile: "", allowedTools: null, defaultSkills: [],
    acpCommand: preset.command, acpArgs: [...preset.args], acpSignInPaths: [...preset.signInPaths],
    ...(runtime === "cli" ? { cliPresetId: preset.id } : {}),
  }, isMacOsSandboxAvailable());
  const rig = await bootLiveHost({ workPartners: true });
  const cwd = mkdtempSync(join(tmpdir(), "jinn-online-"));
  const adapter = new PartnerRuntimeRegistry().get(runtime)!;
  const ctx = rig.partnerManager!.runtimeContext();
  const token = randomBytes(6).toString("hex");
  const first = `Do not use tools. Reply with just the following code: ${token}`;
  async function ask(prompt: string, session: string | null) {
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 90000);
    let started = false;
    let exited = false;
    try {
      const out = await adapter.chatTurn!({
        partner, persona: "", prompt, cwd, authorizedRoots: [cwd], localExecution: "sandboxed",
        externalSessionId: session, modeOverride: null, isCancelled: () => cancel.signal.aborted,
        registerCancel: stop => {
          if (cancel.signal.aborted) stop();
          else cancel.signal.addEventListener("abort", stop, { once: true });
        },
        room: {
          freshPrompt: session ? first + "\n" + prompt : prompt,
          started: () => { started = true; }, cleanup: ok => { exited = ok; },
        },
      }, ctx).catch((error: unknown) => {
        const message = roomFailureMessage(error);
        expect(!started || exited, message + " 未确认进程已退出").toBe(true);
        expect(readdirSync(cwd), message).toEqual([]);
        throw new Error(message);
      });
      expect(started && exited).toBe(true);
      expect(out.receipt?.outputComplete && out.receipt.cleanupConfirmed).toBe(true);
      expect(out.text.trim() === token).toBe(true);
      expect(readdirSync(cwd)).toEqual([]);
      console.info(preset.id, out.receipt?.continuation, out.receipt?.stopReason);
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const out = await ask(first, null);
    if (runtime === "acp" && out.receipt?.canResume) {
      expect(!!out.externalSessionId).toBe(true);
      const next = await ask("Without tools, repeat just the previous code.", out.externalSessionId);
      expect(["loaded", "resumed"]).toContain(next.receipt?.continuation);
    }
    expect(rig.requests).toHaveLength(0);
  } finally {
    await rig.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 210000);

test.skipIf(process.env.JINN_ROOM_ONLINE !== "1")("online mixed room publishes only complete answers", async () => {
  const rig = await bootLiveHost({ workPartners: true });
  const cwd = mkdtempSync(join(tmpdir(), "jinn-mixed-"));
  const manager = rig.partnerManager!;
  const runner = new RoomRunner(manager.runtimeContext(), new PoolAdmissionGate(4), new ResourceLeaseCoordinator(rig.db.client));
  const rooms = new RoomService(runner, rig.sessionHost, manager, new GoalService(rig.repos, new DomainChanges()),
    () => false, () => undefined);
  rig.sessionHost.roomBlocked = id => rooms.blocked(id);
  try {
    const thread = await rig.sessionHost.createThread({ title: "Online room", workspacePath: cwd });
    const request = (input: unknown) => rooms.request(thread.id, input);
    const targets = cases.map(({ runtime, preset }) =>
      rig.configStore.upsertPartner({
        id: preset.id, name: preset.id, description: "只读验证", role: "worker", runtime, enabled: true,
        acpCommand: preset.command, acpArgs: preset.args, acpSignInPaths: preset.signInPaths,
        ...(runtime === "cli" ? { cliPresetId: preset.id } : {}),
      }).id);
    await request({ action: "upgrade", ids: [thread.partnerId, ...targets], defaultId: thread.partnerId });
    const token = randomBytes(6).toString("hex");
    await request({ action: "send", targets, text: `禁止使用工具，只回复以下代码：${token}`, anonymous: true });
    await expect.poll(async () => (await request({ action: "load" })).events.some(e => e.type === "publish"),
      { timeout: 150000, interval: 500 }).toBe(true);
    const { events } = await request({ action: "load" });
    const results = events.filter(e => e.type === "result");
    expect(results.map(e => e.partner).sort()).toEqual([...targets].sort());
    for (const result of results) {
      expect(result.cleanup).toBe(true);
      expect(result.cursor).toBeNull();
      // The independent agy-acp test still requires an actual reply. Here verify that
      // a keychain refusal cannot block peers or publish the failed member's diagnostic.
      if (result.partner === "agy-acp" && result.status === "failed") {
        expect(result.text === new AcpKeychainDeniedError().message).toBe(true);
        console.info("agy-acp keychain denied; verifying failure isolation");
        continue;
      }
      expect(result.status, result.partner).toBe("ok");
      expect(result.text.trim() === token, result.partner).toBe(true);
    }
    expect(events.find(e => e.type === "publish")?.results.slice().sort()).toEqual(results.filter(e => e.status === "ok").map(e => e.id).sort());
    expect(readdirSync(cwd)).toEqual([]);
    expect(rig.requests).toHaveLength(0);
  } finally {
    await rooms.drainAll();
    await rig.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 180000);
