import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeApprovalRig } from "./helpers/approvalRig";
import {
  DEFAULT_PERMISSION_POLICY,
  clearConversationPermissionPresets,
  conversationPermissionPreset,
  conversationPresetsFilePath,
  effectivePermissionPolicy,
  evaluatePermissionDecision,
  evaluatePermissionRule,
  extractGrantSiteFromPayload,
  grantSitePermission,
  grantToolPermission,
  hasFullLocalExecution,
  loadPermissionPolicy,
  permissionExecutionRevision,
  permissionPolicyFilePath,
  revokeToolPermission,
  sanitizePermissionPolicy,
  setConversationPermissionPreset,
  updatePermissionPolicy,
} from "../src/main/safety/permissionPolicy";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "jinn-perm-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("permissionPolicy (Claude-style unified permission rules)", () => {
  it("isolates persisted conversation presets (S1), preserves global rules, and invalidates old grants", () => {
    const path = permissionPolicyFilePath(makeTempHome());
    updatePermissionPolicy(path, { mode: "manual", ask: ["bash"], deny: ["danger"], fileWriteAccess: { mode: "context" } });
    const before = permissionExecutionRevision(path, "a");
    setConversationPermissionPreset(path, "a", "full");
    expect(permissionExecutionRevision(path, "a")).not.toBe(before);
    expect(effectivePermissionPolicy(path, "a")).toMatchObject({ mode: "skip", localExecution: "full", ask: ["bash"], deny: ["danger"] });
    expect(effectivePermissionPolicy(path, "b")).toMatchObject({ mode: "manual", localExecution: "sandboxed" });
    expect(loadPermissionPolicy(path).mode).toBe("manual");
    setConversationPermissionPreset(path, "a", "default");
    expect(effectivePermissionPolicy(path, "a")).toMatchObject({ mode: "auto", localExecution: "sandboxed", fileWriteAccess: { mode: "full" } });
    setConversationPermissionPreset(path, "a", "inherit");
    expect(effectivePermissionPolicy(path, "a").mode).toBe("manual");
    setConversationPermissionPreset(path, "b", "full");
    const revision = permissionExecutionRevision(path, "b");
    clearConversationPermissionPresets(path);
    expect(effectivePermissionPolicy(path, "b").localExecution).toBe("sandboxed");
    expect(permissionExecutionRevision(path, "b")).not.toBe(revision);
  });

  it("persists a conversation preset across an app restart (S1: presets live on disk)", async () => {
    const home = makeTempHome();
    const path = permissionPolicyFilePath(home);
    setConversationPermissionPreset(path, "thr-persist", "full");
    expect(conversationPermissionPreset(path, "thr-persist")).toBe("full");
    // Simulate a restart: a fresh module instance reads only what the file holds.
    vi.resetModules();
    const fresh = await import("../src/main/safety/permissionPolicy");
    expect(fresh.conversationPermissionPreset(path, "thr-persist")).toBe("full");
    expect(fresh.hasFullLocalExecution(fresh.effectivePermissionPolicy(path, "thr-persist"))).toBe(true);
    // The other thread without a preset stays on the base policy.
    expect(fresh.conversationPermissionPreset(path, "thr-other")).toBe("inherit");
  });

  it("grants full local execution explicitly and independently of the ask mode (S1 正交化)", () => {
    const path = permissionPolicyFilePath(makeTempHome());
    // Mode alone (even skip) without the file-write axis grants nothing: full local execution is
    // still an explicit grant, no longer an alias of skip mode.
    const legacy = updatePermissionPolicy(path, { mode: "skip", fileWriteAccess: { mode: "full" } });
    expect(hasFullLocalExecution(legacy)).toBe(false);
    const enabled = updatePermissionPolicy(path, { localExecution: "full" });
    expect(hasFullLocalExecution(enabled)).toBe(true);
    // Narrowing or widening the ask mode never moves the local-execution grant.
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { mode: "auto" }))).toBe(true);
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { mode: "manual" }))).toBe(true);
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { mode: "skip" }))).toBe(true);
    // Only narrowing one of the two real axes revokes it.
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { localExecution: "sandboxed" }))).toBe(false);
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { localExecution: "full", fileWriteAccess: { mode: "directories", roots: [] } }))).toBe(false);
    expect(hasFullLocalExecution(updatePermissionPolicy(path, { localExecution: "full", fileWriteAccess: { mode: "full" } }))).toBe(true);
  });


  it("degrades a corrupt preset file to nothing preset and never widens grants (S1)", () => {
    const home = makeTempHome();
    const path = permissionPolicyFilePath(home);
    writeFileSync(conversationPresetsFilePath(path), "{ not valid json !!", "utf8");
    expect(conversationPermissionPreset(path, "thr-x")).toBe("inherit");
    expect(hasFullLocalExecution(effectivePermissionPolicy(path, "thr-x"))).toBe(false);
  });

  it("keeps preset revisions monotonically increasing across a restart (S1)", async () => {
    const home = makeTempHome();
    const path = permissionPolicyFilePath(home);
    setConversationPermissionPreset(path, "thr-a", "default");
    const first = JSON.parse(readFileSync(conversationPresetsFilePath(path), "utf8")) as { sequence: number };
    const before = first.sequence;
    vi.resetModules();
    const fresh = await import("../src/main/safety/permissionPolicy");
    fresh.setConversationPermissionPreset(path, "thr-b", "full");
    const second = JSON.parse(readFileSync(conversationPresetsFilePath(path), "utf8")) as { sequence: number };
    expect(second.sequence).toBeGreaterThan(before);
    expect(fresh.permissionExecutionRevision(path, "thr-b")).not.toBe(fresh.permissionExecutionRevision(path, "thr-a"));
  });

  it("clear writes an empty preset file so the cleared state survives a restart (S1)", async () => {
    const home = makeTempHome();
    const path = permissionPolicyFilePath(home);
    setConversationPermissionPreset(path, "thr-c", "full");
    clearConversationPermissionPresets(path);
    const persisted = JSON.parse(readFileSync(conversationPresetsFilePath(path), "utf8")) as { presets: Record<string, unknown> };
    expect(Object.keys(persisted.presets)).toHaveLength(0);
    vi.resetModules();
    const fresh = await import("../src/main/safety/permissionPolicy");
    expect(fresh.conversationPermissionPreset(path, "thr-c")).toBe("inherit");
  });

  it("full local execution under a non-skip mode keeps outward actions behind approval (S1 组合断言)", () => {
    const home = makeTempHome();
    const path = permissionPolicyFilePath(home);
    updatePermissionPolicy(path, { mode: "auto", fileWriteAccess: { mode: "full" }, localExecution: "full" });
    const policy = effectivePermissionPolicy(path, "thr-combo");
    expect(hasFullLocalExecution(policy)).toBe(true);
    expect(policy.mode).toBe("auto");
    // A local command under this policy is allowed by mode; an irreversible outward action still asks.
    const localCall = { toolName: "bash", isReadOnly: false, isProtectedAction: false } as const;
    expect(evaluatePermissionRule(policy, localCall)).toBe("allow");
    const outwardCall = { toolName: "gmail_send", isReadOnly: false, isProtectedAction: true } as const;
    expect(evaluatePermissionDecision(policy, outwardCall)).toMatchObject({ decision: "ask", reason: "protected_default" });
  });

  it("keeps file access independent of approvals and does not widen malformed scopes", () => {
    expect(sanitizePermissionPolicy({ mode: "skip" }).fileWriteAccess).toEqual({ mode: "context" });
    expect(sanitizePermissionPolicy({ fileWriteAccess: { mode: "oops" } }).fileWriteAccess).toEqual({ mode: "directories", roots: [] });
    expect(sanitizePermissionPolicy({ fileWriteAccess: { mode: "directories", roots: ["relative", "/Users/Shared", "/Users/Shared"] } }).fileWriteAccess).toEqual({ mode: "directories", roots: ["/Users/Shared"] });
    const path = permissionPolicyFilePath(makeTempHome());
    updatePermissionPolicy(path, { fileWriteAccess: { mode: "full" } });
    updatePermissionPolicy(path, { mode: "skip" });
    expect(loadPermissionPolicy(path).fileWriteAccess).toEqual({ mode: "full" });
  });

  it("enforces strict priority: deny > ask > readOnly > skip > allowlist > mode default", () => {
    const policy = {
      ...DEFAULT_PERMISSION_POLICY,
      mode: "skip" as const,
      deny: ["dangerous_*", "browser_site:evil.example"],
      ask: ["gmail_send", "browser_action:publish"],
      allowSites: ["eleduck.com"],
      allowTools: ["mcp__zai_*"],
    };

    // deny wins even in skip mode and even if readOnly
    expect(
      evaluatePermissionRule(policy, {
        toolName: "dangerous_drop",
        isReadOnly: true,
        isProtectedAction: false,
      }),
    ).toBe("deny");
    expect(
      evaluatePermissionRule(policy, {
        toolName: "mcp__browser__browser_click",
        site: "sub.evil.example",
        isReadOnly: false,
        isProtectedAction: false,
      }),
    ).toBe("deny");

    // ask wins over skip mode and allowlist
    expect(
      evaluatePermissionRule(policy, {
        toolName: "gmail_send",
        isReadOnly: false,
        isProtectedAction: true,
      }),
    ).toBe("ask");
    expect(
      evaluatePermissionRule(policy, {
        toolName: "mcp__browser__browser_click",
        site: "eleduck.com",
        category: "publish",
        isReadOnly: false,
        isProtectedAction: true,
      }),
    ).toBe("ask");

    // skip mode allows ordinary reversible actions silently, but NEVER bypasses protected outward actions
    expect(
      evaluatePermissionDecision(policy, {
        toolName: "edit",
        isReadOnly: false,
        isProtectedAction: false,
      }),
    ).toEqual({ decision: "allow", reason: "skip_mode" });
    expect(
      evaluatePermissionDecision(policy, {
        toolName: "mcp__browser__browser_click",
        site: "other.example",
        category: "send",
        isReadOnly: false,
        isProtectedAction: true,
      }),
    ).toEqual({ decision: "ask", reason: "protected_default" });
  });

  it("allows read-only calls in manual mode while asking for non-read calls", () => {
    const manual = { ...DEFAULT_PERMISSION_POLICY, mode: "manual" as const };
    expect(
      evaluatePermissionRule(manual, {
        toolName: "read",
        isReadOnly: true,
        isProtectedAction: false,
      }),
    ).toBe("allow");
    expect(
      evaluatePermissionRule(manual, {
        toolName: "edit",
        isReadOnly: false,
        isProtectedAction: false,
      }),
    ).toBe("ask");
  });

  it("honors permanent site and tool allowlists in auto mode while protecting checkpoints", () => {
    const home = makeTempHome();
    const file = permissionPolicyFilePath(home);

    expect(loadPermissionPolicy(file)).toEqual(DEFAULT_PERMISSION_POLICY);

    grantSitePermission(file, "www.eleduck.com");
    grantToolPermission(file, "mcp__zai_web_reader__*");
    const persisted = loadPermissionPolicy(file);

    expect(persisted.allowSites).toEqual(["eleduck.com"]);
    expect(persisted.allowTools).toEqual(["mcp__zai_web_reader__*"]);

    // Coarse site/tool allowlists allow non-protected actions, but protected outward actions still require scoped approval
    expect(
      evaluatePermissionRule(persisted, {
        toolName: "mcp__browser__browser_click",
        site: "jobs.eleduck.com",
        category: "navigate",
        isReadOnly: false,
        isProtectedAction: false,
        isCheckpoint: false,
      }),
    ).toBe("allow");
    expect(
      evaluatePermissionRule(persisted, {
        toolName: "mcp__browser__browser_click",
        site: "jobs.eleduck.com",
        category: "send",
        isReadOnly: false,
        isProtectedAction: true,
        isCheckpoint: false,
      }),
    ).toBe("ask");

    // Checkpoint action (purchase/delete/finance) still asks even on allowlisted site
    expect(
      evaluatePermissionRule(persisted, {
        toolName: "mcp__browser__browser_click",
        site: "eleduck.com",
        category: "purchase",
        isReadOnly: false,
        isProtectedAction: true,
        isCheckpoint: true,
      }),
    ).toBe("ask");

    // Wildcard tool allowlist works for reversible tools and can be cleanly revoked
    expect(
      evaluatePermissionRule(persisted, {
        toolName: "mcp__zai_web_reader__webReader",
        isReadOnly: false,
        isProtectedAction: false,
      }),
    ).toBe("allow");
    revokeToolPermission(file, "mcp__zai_web_reader__*");
    expect(loadPermissionPolicy(file).allowTools).toEqual([]);

    // Mode update persists cleanly
    const updated = updatePermissionPolicy(file, { mode: "skip" });
    expect(updated.mode).toBe("skip");
    expect(loadPermissionPolicy(file).mode).toBe("skip");
  });

  it("lets the person allow one capability for good, and only at that capability's own gate", () => {
    const home = makeTempHome();
    const file = permissionPolicyFilePath(home);
    const script = {
      toolName: "mcp__browser__browser_evaluate",
      site: "notion.so",
      category: "scripts",
      isReadOnly: false,
      isProtectedAction: true,
      isCheckpoint: false,
    };
    // Without the allowance the capability is asked about.
    expect(evaluatePermissionRule(loadPermissionPolicy(file), { ...script, isCapabilityGate: true })).toBe("ask");

    const allowed = updatePermissionPolicy(file, { allowCapabilities: ["scripts"] });
    expect(loadPermissionPolicy(file).allowCapabilities).toEqual(["scripts"]);
    expect(evaluatePermissionDecision(allowed, { ...script, isCapabilityGate: true })).toEqual({
      decision: "allow",
      reason: "capability_allowlist",
    });

    // The allowance is for the capability's own gate: the same kind on an outward action still asks.
    expect(evaluatePermissionRule(allowed, script)).toBe("ask");
    // Never for a step the person said to always be asked about, nor where their rules deny.
    expect(evaluatePermissionRule(allowed, { ...script, isCapabilityGate: true, isCheckpoint: true })).toBe("ask");
    expect(evaluatePermissionRule({ ...allowed, deny: ["browser_site:notion.so"] }, { ...script, isCapabilityGate: true })).toBe("deny");

    // Duplicates and anything that is not a name are dropped.
    expect(sanitizePermissionPolicy({ mode: "auto", allowCapabilities: ["scripts", "scripts", 3, " send"] }).allowCapabilities).toEqual([
      "scripts",
      "send",
    ]);
  });

  it("extracts normalized site from approval payloads", () => {
    expect(extractGrantSiteFromPayload(JSON.stringify({ grantSite: "www.Eleduck.com" }))).toBe("eleduck.com");
    expect(extractGrantSiteFromPayload(JSON.stringify({ actionSite: "freelancer.com" }))).toBe("freelancer.com");
    expect(extractGrantSiteFromPayload("not-json")).toBeNull();
  });
});

describe("S1 orthogonality end-to-end through the real evaluator (S1 review R-8)", () => {
  it("keeps outward shell mutations on approval under {auto, full files, full local execution}", async () => {
    const rig = await makeApprovalRig();
    try {
      const policyPath = permissionPolicyFilePath(rig.paths.homeDir);
      const policy = updatePermissionPolicy(policyPath, { mode: "auto", fileWriteAccess: { mode: "full" }, localExecution: "full" });
      expect(policy.mode).toBe("auto");
      expect(hasFullLocalExecution(effectivePermissionPolicy(policyPath, "thr-r8"))).toBe(true);

      // A plain local command runs in auto mode without a card: orthogonality must not cost the
      // person their everyday local work.
      const local = await rig.evaluate("thr-r8", "tc-local", "bash", { command: "ls -la" });
      expect(local.allow).toBe(true);

      // git push is an outward shell mutation: no-sandbox bash does not wave it through — a card.
      const waiting = rig.evaluate("thr-r8", "tc-push", "bash", { command: "git push origin main" });
      const pending = await vi.waitFor(async () => {
        const all = await rig.approvalService.listPending();
        expect(all).toHaveLength(1);
        return all;
      });
      await rig.approvalService.resolve(pending[0]!.id, "denied");
      const push = await waiting;
      expect(push.allow).toBe(false);
      expect(push.stopped).not.toBe("blocked");
    } finally {
      rig.close();
    }
  });
});
