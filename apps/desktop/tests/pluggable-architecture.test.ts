import { expectLog } from "./helpers/strictLogs";
import { testScopeResolver } from "./helpers/testScope";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runAcpPrompt } from "../src/main/partners/acpClient";
import { ExtensionConfigRegistry } from "../src/main/pi/extensionConfigRegistry";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { InboxSourceRegistry } from "../src/main/pi/inboxSourceRegistry";
import {
  buildWorkspaceSeatbeltProfile,
  isMacOsSandboxAvailable,
  wrapCommandInSeatbelt,
} from "../src/main/safety/seatbeltSandbox";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import {
  type ExtensionConfigRegistration,
  type InboxSourceRegistration,
  type JinnHostBridge,
  setJinnHostBridge,
} from "../src/shared/hostBridge";

const execFileAsync = promisify(execFile);

afterEach(() => {
  setJinnHostBridge(null);
});

describe("Pluggable Architecture: SDK, Dynamic Metadata, Extension Config UI, Local Creation, Seatbelt & ACP", () => {
  it("hydrates dynamic tool labels from loaded Pi packages and creates + hot-reloads a local extension", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-v2-pluggable-"));
    try {
      const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
      const configStore = new ConfigStore(paths);
      const extensionManager = new ExtensionManager(paths, configStore);

      await extensionManager.reload({ probeMcp: false });
      const meta = extensionManager.listToolMetadata();
      expect(meta.length).toBeGreaterThan(15);

      const browserIdentityMeta = meta.find((m) => m.name === "browser_identity");
      expect(browserIdentityMeta?.label).toBe("浏览器身份与标签");
      const extListMeta = meta.find((m) => m.name === "extensions_list");
      expect(extListMeta?.label).toBe("查看扩展与技能");

      // Agent / User creates a brand-new local Pi extension and hot-reloads it
      const created = await extensionManager.createLocalExtension(
        "echo-helper",
        `import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi) {
  pi.registerTool(defineTool({
    name: "echo_ping",
    label: "自定义回声测试",
    description: "Test custom local extension tool",
    parameters: Type.Object({ msg: Type.String() }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: "pong:" + params.msg }], details: { ok: true } };
    },
  }));
}`,
      );

      expect(existsSync(created.path)).toBe(true);
      const updatedMeta = extensionManager.listToolMetadata();
      const customMeta = updatedMeta.find((m) => m.name === "echo_ping");
      expect(customMeta?.label).toBe("自定义回声测试");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("registers and clears declarative extension config panel when optional Gmail plugin is toggled", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-v2-ext-config-"));
    try {
      const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
      const configStore = new ConfigStore(paths);
      const extensionManager = new ExtensionManager(paths, configStore);
      const inboxSourceRegistry = new InboxSourceRegistry();
      const extensionConfigRegistry = new ExtensionConfigRegistry();
      const secretMap = new Map<string, string>();

      extensionManager.onBeforeReload(() => {
        inboxSourceRegistry.clear();
        extensionConfigRegistry.clear();
      });

      // Minimal HostBridge stub sufficient for pi-ext-gmail
      setJinnHostBridge({
        protocolVersion: 1,
        resolveThreadId: (id: string) => id,
        inbox: {
          registerSource: (src: InboxSourceRegistration) => inboxSourceRegistry.register(src),
          unregisterSource: (id: string) => inboxSourceRegistry.unregister(id),
        },
        ui: {
          registerExtensionConfig: (cfg: ExtensionConfigRegistration) => extensionConfigRegistry.register(cfg),
          unregisterExtensionConfig: (id: string) => extensionConfigRegistry.unregister(id),
        },
        secrets: {
          get: async (name: string) => secretMap.get(name) ?? null,
          set: async (name: string, value: string) => {
            secretMap.set(name, value);
          },
          listNames: async () => Array.from(secretMap.keys()),
          delete: async (name: string) => secretMap.delete(name),
        },
        oauth: {
          listAccounts: async () => [],
          logout: async () => false,
        },
        cursors: {
          get: async () => null,
          set: async () => ({}),
        },
        safety: {
          registerRiskClassifier: () => undefined,
        },
      } as unknown as JinnHostBridge, testScopeResolver);

      const initial = await extensionManager.reload({ probeMcp: false });
      const gmailPkg = initial.find((e) => e.name === "@jinn/pi-ext-gmail");
      expect(gmailPkg).toBeDefined();
      expect(gmailPkg?.enabled).toBe(false);
      expect((await extensionConfigRegistry.listSnapshots()).some((s) => s.extensionId === "@jinn/pi-ext-gmail")).toBe(false);

      // Enable @jinn/pi-ext-gmail -> declarative config panel appears automatically
      await extensionManager.toggleExtension(gmailPkg!.id, true);
      const snapshots = await extensionConfigRegistry.listSnapshots();
      const gmailPanel = snapshots.find((s) => s.extensionId === "@jinn/pi-ext-gmail");
      expect(gmailPanel).toBeDefined();
      // A build that carries its own Google client asks only for the mailbox; one that does not
      // asks for the client. Both are the same declarative panel, filled differently.
      const fieldKeys = (gmailPanel?.fields ?? []).map((field) => field.key);
      expect([
        ["clientId", "clientSecret", "email", "label"],
        ["email", "label"],
      ]).toContainEqual(fieldKeys);
      expect(gmailPanel?.actions.map((a) => a.id)).toEqual(["connect", "set_label", "sync", "disconnect"]);

      // Save secret through generic config panel -> stored in Keychain stub
      const saveRes = await extensionConfigRegistry.saveValues("@jinn/pi-ext-gmail", {
        clientId: "test-client-id.apps.googleusercontent.com",
      });
      expect(saveRes.ok).toBe(true);
      expect(secretMap.get("ext:pi-ext-gmail:gmail:oauth_client_id")).toBe("test-client-id.apps.googleusercontent.com");

      const afterSave = await extensionConfigRegistry.listSnapshots();
      const gmailAfterSave = afterSave.find((s) => s.extensionId === "@jinn/pi-ext-gmail");
      expect(gmailAfterSave?.status.configuredSecrets).toContain("clientId");

      // Disable @jinn/pi-ext-gmail -> config panel cleanly disappears
      await extensionManager.toggleExtension(gmailPkg!.id, false);
      expect((await extensionConfigRegistry.listSnapshots()).some((s) => s.extensionId === "@jinn/pi-ext-gmail")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces OS-level Seatbelt workspace write isolation on macOS (defeats python/node regex bypasses)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-v2-seatbelt-"));
    const authorizedDir = join(root, "authorized");
    const forbiddenDir = join(root, "forbidden");
    mkdirSync(authorizedDir, { recursive: true });
    mkdirSync(forbiddenDir, { recursive: true });

    try {
      const profile = buildWorkspaceSeatbeltProfile([authorizedDir]);
      expect(profile).toContain("(deny file-write*)");
      expect(profile).toContain(authorizedDir);

      if (!isMacOsSandboxAvailable()) return;

      // 1. Write inside authorized workspace succeeds even via node -e
      const okPath = join(authorizedDir, "inside.txt");
      const wrappedOk = wrapCommandInSeatbelt(
        `${process.execPath} -e 'require("fs").writeFileSync(${JSON.stringify(okPath)}, "ok")'`,
        [authorizedDir],
      );
      await execFileAsync("/bin/zsh", ["-lc", wrappedOk], { cwd: authorizedDir });
      expect(existsSync(okPath)).toBe(true);

      // 2. Write outside authorized workspace via node -e (which regex cannot catch) is blocked by macOS kernel
      // Note: tmpdir() itself is under /var/folders (allowed for temp), so test against a path in $HOME
      const homeEscapeTarget = join(process.env.HOME ?? "/Users", `.jinn-seatbelt-probe-${Date.now()}`);
      const wrappedDeny = wrapCommandInSeatbelt(
        `${process.execPath} -e 'require("fs").writeFileSync(${JSON.stringify(homeEscapeTarget)}, "nope")'`,
        [authorizedDir],
      );
      let failed = false;
      try {
        await execFileAsync("/bin/zsh", ["-lc", wrappedDeny], { cwd: authorizedDir });
      } catch {
        failed = true;
      } finally {
        rmSync(homeEscapeTarget, { force: true });
      }
      expect(failed).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("executes a real ACP JSON-RPC 2.0 stdio agent end-to-end (initialize -> session/new -> session/prompt)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jinn-v2-acp-"));
    try {
      const mockAcpServer = join(import.meta.dirname, "helpers", "acpAgentStub.mjs");
      const outcome = await runAcpPrompt({
        command: process.execPath,
        args: [mockAcpServer],
        cwd: root,
        prompt: "hello-acp",
        timeoutMs: 10_000,
      });

      expect(outcome.sessionId).toBe("acp-sess-42");
      expect(outcome.stopReason).toBe("end_turn");
      expect(outcome.text).toBe("ACP_OK:hello-acp");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("preserves the saved configuration receipt if a refresh fails, including combined actions", async () => {
  expectLog("Failed to refresh extensions after saving configuration");
  let refreshes = 0;
  const registry = new ExtensionConfigRegistry(async () => {
    refreshes++;
    throw new Error("fixture refresh failure");
  });
  registry.register({
    extensionId:"fixture", title:"Fixture", description:"", fields:[], actions:[],
    async getStatus() { return {summary:"",connected:false,values:{},configuredSecrets:[]}; },
    async saveValues() { return {ok:true,message:"保存完成"}; },
    async runAction(action) { return {ok:false,message:"服务未连接",configurationSaved:action === "start"}; },
  });
  expect(await registry.runAction("fixture","probe")).toMatchObject({configurationSaved:false});
  expect(refreshes).toBe(0);
  expect(await registry.saveValues("fixture",{})).toMatchObject({ok:false,configurationSaved:true});
  expect(await registry.runAction("fixture","start")).toMatchObject({ok:false,configurationSaved:true});
  expect(refreshes).toBe(2);
});
