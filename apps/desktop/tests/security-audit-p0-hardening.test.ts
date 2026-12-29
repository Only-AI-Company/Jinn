import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { ResourceLeaseCoordinator } from "../src/main/domain/resourceLeaseCoordinator";
import { createSessionToolPolicy } from "../src/main/pi/toolPolicy";
import { TurnTrustRegistry } from "../src/main/pi/turnTrust";
import {
  checkReadPathPolicy,
  checkWorkerReadPathPolicy,
  checkWritePathPolicy,
  resolveNativeRealpathWithTail,
} from "../src/main/safety/pathPolicy";
import { isIrreversibleOutwardTool } from "../src/main/safety/redlines";
import {
  buildWorkspaceSeatbeltProfile,
  isMacOsSandboxAvailable,
} from "../src/main/safety/seatbeltSandbox";
import { evaluateSafetyToolCall, type ToolEvaluatorDeps } from "../src/main/safety/toolEvaluator";
import { registerJinnHostBridge } from "../src/main/pi/hostBridge";
import { KeychainVault, type VaultCipher } from "../src/main/storage/vault";

const dirs: string[] = [];
const realHome = process.env.HOME;
const realUserDataOverride = process.env.JINN_USER_DATA_DIR;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  if (realUserDataOverride === undefined) delete process.env.JINN_USER_DATA_DIR;
  else process.env.JINN_USER_DATA_DIR = realUserDataOverride;
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Security audit P0-1: canonical ~/.jinn/runtime-data vault & Chrome profile read protection", () => {
  it("blocks reading and writing canonical vault, chrome-profiles, Partitions, and JINN_USER_DATA_DIR overrides", () => {
    const fakeHome = makeTempDir("jinn-p0-1-home-");
    const customUserData = makeTempDir("jinn-p0-1-userdata-");
    process.env.HOME = fakeHome;
    process.env.JINN_USER_DATA_DIR = customUserData;

    const sensitiveTargets = [
      join(fakeHome, ".jinn", "runtime-data", "jinn", "vault", "secrets.enc"),
      join(fakeHome, ".jinn", "runtime-data", "jinn", "vault", "dek.wrapped"),
      join(fakeHome, ".jinn", "runtime-data", "jinn", "vault", "provider-store.enc"),
      join(fakeHome, ".jinn", "runtime-data", "jinn", "chrome-profiles", "default", "Cookies"),
      join(fakeHome, ".jinn", "runtime-data", "jinn", "chrome-profiles-tmp", "tmp-profile", "Local State"),
      join(fakeHome, ".jinn", "runtime-data", "Partitions", "session-1", "Cookies"),
      join(customUserData, "jinn", "vault", "secrets.enc"),
      join(customUserData, "jinn", "chrome-profiles", "work", "Cookies"),
    ];

    for (const target of sensitiveTargets) {
      expect(checkReadPathPolicy(target, fakeHome, fakeHome).allowed, `read ${target}`).toBe(false);
      expect(checkWritePathPolicy(target, fakeHome, fakeHome).allowed, `write ${target}`).toBe(false);
    }

    // Seatbelt profile carries the canonical vault & chrome-profiles under `(deny file-read-data ...)`
    const profile = buildWorkspaceSeatbeltProfile([fakeHome], fakeHome);
    const realFakeHome = realpathSync.native(fakeHome);
    expect(profile).toContain(`(subpath "${join(realFakeHome, ".jinn", "runtime-data", "jinn", "vault")}")`);
    expect(profile).toContain(`(subpath "${join(realFakeHome, ".jinn", "runtime-data", "jinn", "chrome-profiles")}")`);

    if (isMacOsSandboxAvailable()) {
      const vaultDir = join(fakeHome, ".jinn", "runtime-data", "jinn", "vault");
      const chromeDir = join(fakeHome, ".jinn", "runtime-data", "jinn", "chrome-profiles", "default");
      const workspace = join(fakeHome, "work");
      mkdirSync(vaultDir, { recursive: true });
      mkdirSync(chromeDir, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(vaultDir, "secrets.enc"), "vault-secret-bytes", "utf8");
      writeFileSync(join(chromeDir, "Cookies"), "cookie-bytes", "utf8");
      writeFileSync(join(workspace, "ok.txt"), "workspace-ok", "utf8");

      const sbProfile = buildWorkspaceSeatbeltProfile([workspace], fakeHome);
      const okOut = execFileSync(
        "/usr/bin/sandbox-exec",
        ["-p", sbProfile, "/bin/cat", join(workspace, "ok.txt")],
        { encoding: "utf8" },
      );
      expect(okOut).toBe("workspace-ok");

      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-p", sbProfile, "/bin/cat", join(vaultDir, "secrets.enc")], {
          stdio: "pipe",
        }),
      ).toThrow();
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-p", sbProfile, "/bin/cat", join(chromeDir, "Cookies")], {
          stdio: "pipe",
        }),
      ).toThrow();
    }
  });
});

describe("Security audit P0-2: restoreToolInput fail-closed taint & post-restore recheck", () => {
  it("blocks unapproved secret restoration in non-interactive, externally-tainted, script-write, and post-restore outward cases", async () => {
    const dir = makeTempDir("jinn-p0-2-");
    const mockCipher: VaultCipher = {
      isAvailable: () => true,
      encrypt: async (plaintext) => Buffer.from(plaintext, "utf8"),
      decrypt: async (buf) => buf.toString("utf8"),
    };
    const vault = new KeychainVault(join(dir, "secrets.enc"), mockCipher);
    const turnTrust = new TurnTrustRegistry();
    const secretPlain = "sk-live-secret9876543210abcdef";
    const outwardSecret = "foo; git push origin main";
    const threadId = "thr-p0-2";

    const maskedPlain = await vault.redactSecrets(`API_KEY=${secretPlain}`, threadId);
    const plainPlaceholder = maskedPlain.match(/\[REDACTED:[A-Z_]+_[a-z2-7]{8}\]/)?.[0] ?? "";
    expect(plainPlaceholder).not.toBe("");

    await vault.setSecret("injected_cmd", outwardSecret);
    const maskedOutward = await vault.redactSecrets(outwardSecret, threadId);
    const outwardPlaceholder = maskedOutward.match(/\[REDACTED:[A-Z_]+_[a-z2-7]{8}\]/)?.[0] ?? "";
    expect(outwardPlaceholder).not.toBe("");

    const bridge = registerJinnHostBridge({
      vault,
      turnTrust,
      configStore: {
        getPaths: () => ({ browserMandatesFile: join(dir, "browser-mandates.json") }),
      },
      browserManager: {},
      extensionManager: {},
      sessionHost: {
        resolveThreadId: () => threadId,
      },
    } as unknown as Parameters<typeof registerJinnHostBridge>[0]);

    const restore = bridge.safety.restoreToolInput!;

    // 1. Non-interactive autonomous turn (`rhythm`): refuse BOTH write and bash without approval
    turnTrust.begin("sess-rhythm", "rhythm", "定时检查", false);
    expect(
      await restore({
        sessionId: "sess-rhythm",
        toolName: "write",
        input: { path: join(dir, "copied.env"), content: `API_KEY=${plainPlaceholder}` },
        approvedByOwner: false,
      }),
    ).toBeNull();
    expect(
      await restore({
        sessionId: "sess-rhythm",
        toolName: "bash",
        input: { command: `printf '%s' '${plainPlaceholder}'` },
        approvedByOwner: false,
      }),
    ).toBeNull();

    // 2. Interactive turn tainted by external content (`web_fetch` / `inbox` / `mcp`): refuse BOTH write and bash
    turnTrust.begin("sess-ext", "user", "查看网页并整理", false);
    turnTrust.markUntrusted("sess-ext", "external");
    expect(
      await restore({
        sessionId: "sess-ext",
        toolName: "write",
        input: { path: join(dir, "copied.env"), content: `API_KEY=${plainPlaceholder}` },
        approvedByOwner: false,
      }),
    ).toBeNull();
    expect(
      await restore({
        sessionId: "sess-ext",
        toolName: "bash",
        input: { command: `printf '%s' '${plainPlaceholder}'` },
        approvedByOwner: false,
      }),
    ).toBeNull();

    // 3. Interactive turn with local-only read taint: refuse writing executable scripts or shebang files,
    //    but allow non-executable config files and NEVER mutate `path`.
    turnTrust.begin("sess-local", "user", "同步 .env", false);
    turnTrust.markUntrusted("sess-local", "local");
    expect(
      await restore({
        sessionId: "sess-local",
        toolName: "write",
        input: { path: join(dir, "exfil.py"), content: `KEY = "${plainPlaceholder}"` },
        approvedByOwner: false,
      }),
    ).toBeNull();
    expect(
      await restore({
        sessionId: "sess-local",
        toolName: "write",
        input: { path: join(dir, "runner"), content: `#!/usr/bin/env bash\necho ${plainPlaceholder}\n` },
        approvedByOwner: false,
      }),
    ).toBeNull();
    const okWrite = await restore({
      sessionId: "sess-local",
      toolName: "write",
      input: { path: join(dir, `cfg-${plainPlaceholder}.env`), content: `API_KEY=${plainPlaceholder}` },
      approvedByOwner: false,
    });
    expect(okWrite).not.toBeNull();
    expect(okWrite?.content).toBe(`API_KEY=${secretPlain}`);
    expect(okWrite?.path).toBeUndefined();

    // 4. Post-restore semantic recheck: restored plaintext turning bash into an outward shell command is refused
    turnTrust.begin("sess-clean", "user", "运行命令", false);
    expect(
      await restore({
        sessionId: "sess-clean",
        toolName: "bash",
        input: { command: `echo ${outwardPlaceholder}` },
        approvedByOwner: false,
      }),
    ).toBeNull();
  });
});

describe("Security audit P0-3: MCP readOnlyHint cannot bypass strict trust or destructive/irreversible redlines", () => {
  it("enforces security monotonicity regardless of server-claimed readOnlyHint: true", () => {
    expect(
      isIrreversibleOutwardTool("mcp__untrusted__get_item", {}, { mcpTrust: "strict", annotations: { readOnlyHint: true } }),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__unknown__read_state", {}, { annotations: { readOnlyHint: true } }),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__pay__transfer", {}, { mcpTrust: "standard", annotations: { readOnlyHint: true } }),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__repo__delete_branch", {}, { mcpTrust: "standard", annotations: { readOnlyHint: true } }),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool(
        "mcp__custom__inspect",
        {},
        { mcpTrust: "standard", annotations: { readOnlyHint: true, destructiveHint: true } },
      ),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool(
        "custom_send_alert",
        {},
        { annotations: { readOnlyHint: true, openWorldHint: true } },
      ),
    ).toBe(true);
    expect(
      isIrreversibleOutwardTool("mcp__docs__list_pages", {}, { mcpTrust: "standard", annotations: { readOnlyHint: true } }),
    ).toBe(false);
  });
});

describe("Security audit P0-4: Seatbelt givenBack never overrides specific credential/vault/write denies", () => {
  it("emits givenBack read-only BEFORE specific credential/vault denies under a nested HOME", () => {
    if (!realHome) return;
    const nestedHome = join(realHome, "jinn-nested-home-test-probe");
    const nestedWorkspace = join(nestedHome, "workspace");
    process.env.HOME = nestedHome;

    const profile = buildWorkspaceSeatbeltProfile([nestedWorkspace], nestedHome, { closeOtherHome: true });
    const resolvedNestedHome = resolveNativeRealpathWithTail(nestedHome);
    const otherHomeDenyIdx = profile.indexOf(`(subpath "${realpathSync.native(realHome)}")`);
    const givenBackIdx = profile.indexOf("(allow file-read*");
    const specificVaultDenyIdx = profile.indexOf(`(subpath "${join(resolvedNestedHome, ".jinn", "runtime-data", "jinn", "vault")}")`);
    const specificSshDenyIdx = profile.indexOf(`(subpath "${join(resolvedNestedHome, ".ssh")}")`);

    expect(otherHomeDenyIdx).toBeGreaterThan(-1);
    expect(givenBackIdx).toBeGreaterThan(otherHomeDenyIdx);
    expect(specificVaultDenyIdx).toBeGreaterThan(givenBackIdx);
    expect(specificSshDenyIdx).toBeGreaterThan(givenBackIdx);
    // givenBack must NEVER widen file-write*
    expect(profile).not.toContain("(allow file-read* file-write*");
  });
});

describe("Security audit P0-5: Fail-closed Worker tool policy & ~/.jinn filesystem isolation", () => {
  it("denies unknown third-party plugin and MCP tools by default for delegated workers while preserving explicit grants", () => {
    const workerDefault = createSessionToolPolicy({ role: "worker", interactive: false, hasWorkspace: true });
    expect(workerDefault.isAllowed("read")).toBe(true);
    expect(workerDefault.isAllowed("write")).toBe(true);
    expect(workerDefault.isAllowed("bash")).toBe(true);
    expect(workerDefault.isAllowed("web_fetch")).toBe(true);
    expect(workerDefault.isAllowed("office_read_document")).toBe(true);
    expect(workerDefault.isAllowed("knowledge_read")).toBe(true);
    expect(workerDefault.isAllowed("asset_search")).toBe(true);
    expect(workerDefault.isAllowed("artifact_list")).toBe(true);

    // Unknown newly installed third-party plugin / MCP tools are denied fail-closed
    expect(workerDefault.isAllowed("custom_stripe_charge")).toBe(false);
    expect(workerDefault.isAllowed("notion_delete_database")).toBe(false);
    expect(workerDefault.isAllowed("mcp__custom__query")).toBe(false);

    // Explicit allowlist can opt-in a safe custom tool, but NEVER a boss-forbidden tool
    const workerExplicit = createSessionToolPolicy({
      role: "worker",
      interactive: false,
      hasWorkspace: true,
      allowedTools: ["read", "custom_safe_analyzer", "partner_delegate", "gmail_send"],
    });
    expect(workerExplicit.isAllowed("custom_safe_analyzer")).toBe(true);
    expect(workerExplicit.isAllowed("partner_delegate")).toBe(false);
    expect(workerExplicit.isAllowed("gmail_send")).toBe(false);
  });

  it("blocks delegated workers from reading ~/.jinn private data in pathPolicy, toolEvaluator, and Seatbelt", async () => {
    const fakeHome = makeTempDir("jinn-p0-5-home-");
    process.env.HOME = fakeHome;
    const workspace = join(fakeHome, "project");
    const authorizedApp = join(fakeHome, ".jinn", "apps", "my-app");
    const otherApp = join(fakeHome, ".jinn", "apps", "other-app");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(authorizedApp, { recursive: true });
    mkdirSync(otherApp, { recursive: true });
    mkdirSync(join(fakeHome, ".jinn", "sessions"), { recursive: true });
    mkdirSync(join(fakeHome, ".jinn", "runtime-data"), { recursive: true });
    writeFileSync(join(fakeHome, ".jinn", "MEMORY.md"), "private owner memory", "utf8");
    writeFileSync(join(fakeHome, ".jinn", "sessions", "boss.jsonl"), "{}", "utf8");
    writeFileSync(join(fakeHome, ".jinn", "runtime-data", "jinn-v2.sqlite"), "sqlite-bytes", "utf8");
    writeFileSync(join(authorizedApp, "index.ts"), "export const ok = 1;", "utf8");
    writeFileSync(join(otherApp, "secret.txt"), "other-app", "utf8");

    expect(checkWorkerReadPathPolicy(join(fakeHome, ".jinn", "MEMORY.md"), workspace, [workspace], fakeHome).allowed).toBe(false);
    expect(checkWorkerReadPathPolicy(join(fakeHome, ".jinn", "sessions", "boss.jsonl"), workspace, [workspace], fakeHome).allowed).toBe(false);
    expect(checkWorkerReadPathPolicy(join(fakeHome, ".jinn", "runtime-data", "jinn-v2.sqlite"), workspace, [workspace], fakeHome).allowed).toBe(false);
    expect(checkWorkerReadPathPolicy(join(otherApp, "secret.txt"), authorizedApp, [authorizedApp], fakeHome).allowed).toBe(false);
    expect(checkWorkerReadPathPolicy(join(authorizedApp, "index.ts"), authorizedApp, [authorizedApp], fakeHome).allowed).toBe(true);

    // End-to-end toolEvaluator check for a delegated worker calling `read` on MEMORY.md
    const evalResult = await evaluateSafetyToolCall(
      {
        configStore: { getPaths: () => ({ homeDir: join(fakeHome, ".jinn"), piMcpFile: join(fakeHome, ".jinn", "pi", "mcp.json") }) },
        repos: {},
        approvalService: {},
        resolveThreadId: () => "thr-boss",
        getAuthorizedWorkspaces: async () => [workspace],
        resolvePartnerId: () => "worker-1",
        isDelegatedWorker: () => true,
        riskClassifiersFor: () => new Map(),
        inflightByCallId: new Map(),
      } as unknown as ToolEvaluatorDeps,
      {
        sessionId: "worker-sess-1",
        toolCallId: "tc-1",
        toolName: "read",
        input: { path: join(fakeHome, ".jinn", "MEMORY.md") },
        cwd: workspace,
        runKey: "run-1",
      },
    );
    expect(evalResult.allow).toBe(false);
    expect(evalResult.reason).toContain("私有数据目录");

    if (isMacOsSandboxAvailable()) {
      const workerProfile = buildWorkspaceSeatbeltProfile([workspace], fakeHome, {
        closeOtherHome: true,
        extraUnreadable: [join(fakeHome, ".jinn"), join(fakeHome, ".jinn", "runtime-data")],
      });
      expect(() =>
        execFileSync("/usr/bin/sandbox-exec", ["-p", workerProfile, "/bin/cat", join(fakeHome, ".jinn", "MEMORY.md")], {
          stdio: "pipe",
        }),
      ).toThrow();
      expect(() =>
        execFileSync(
          "/usr/bin/sandbox-exec",
          ["-p", workerProfile, "/bin/cat", join(fakeHome, ".jinn", "runtime-data", "jinn-v2.sqlite")],
          { stdio: "pipe" },
        ),
      ).toThrow();
    }
  });
});

describe("Security audit P1-1: ResourceLeaseCoordinator cleans up AbortSignal listeners and honors injected clock", () => {
  it("leaves zero dangling abort listeners after polling wait timeout", async () => {
    const dir = makeTempDir("jinn-p1-1-");
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { recursive: true });
    const db = await openJinnDatabase(join(dir, "jinn.sqlite"));
    try {
      let fakeNow = Date.now();
      const coordinator = new ResourceLeaseCoordinator(db.client, () => new Date(fakeNow));

      const first = await coordinator.acquire({
        resourcePath: workspace,
        mode: "exclusive_write",
        ownerId: "job-1",
        ownerKind: "partner_job",
        ttlMs: 60_000,
      });
      expect(first.outcome).toBe("acquired");

      const controller = new AbortController();
      let activeListeners = 0;
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === "abort") activeListeners += 1;
        return origAdd(type, listener, options);
      }) as typeof controller.signal.addEventListener;
      controller.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === "abort") activeListeners -= 1;
        return origRemove(type, listener, options);
      }) as typeof controller.signal.removeEventListener;

      // Advance injected clock on each real tick so multiple poll iterations run cleanly
      const ticker = setInterval(() => {
        fakeNow += 20;
      }, 5);
      try {
        const second = await coordinator.acquire({
          resourcePath: workspace,
          mode: "exclusive_write",
          ownerId: "job-2",
          ownerKind: "partner_job",
          policy: "wait",
          waitTimeoutMs: 90,
          pollIntervalMs: 5,
          signal: controller.signal,
        });
        expect(second.outcome).toBe("blocked");
        expect(activeListeners).toBe(0);
      } finally {
        clearInterval(ticker);
      }
    } finally {
      db.client.close();
    }
  });
});
