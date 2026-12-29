import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MCP_PRESETS, MCP_SECRET_NAME_PATTERN, presetSecretName } from "../src/shared/mcpPresets";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { KeychainVault } from "../src/main/storage/vault";
import { createTestCipher } from "./helpers/vaultTestKit";
import { buildPiLoadedMcpConfig, collectConfiguredMcpEntries } from "../src/main/pi/mcpConfigLoader";
import { upsertMcpServerEntry } from "../src/main/pi/mcpServerConfig";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MCP settings: remote servers with a key in the Keychain", () => {
  it("accepts the entry names the dialog and presets actually show, including the mcp: namespace colon", () => {
    // The dialog pre-fills `mcp:<server>:key`; the vault stores exactly that string. A pattern
    // without the colon rejected every preset and every edited server before the key was stored.
    for (const name of [presetSecretName("tavily"), presetSecretName("github"), "mcp:e6-crm:key", "my-server-key"]) {
      expect(MCP_SECRET_NAME_PATTERN.test(name), name).toBe(true);
    }
    for (const name of [" mcp:x:key", "-mcp:x", "mcp key", ""]) {
      expect(MCP_SECRET_NAME_PATTERN.test(name), name).toBe(false);
    }
  });

  it("starts a remote search preset with its key resolved from the Keychain, and never without it", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "jinn-mcp-home-"));
    tempDirs.push(homeDir);
    const paths = resolveJinnPaths({ homeDir, userDataDir: join(homeDir, "data") });
    new ConfigStore(paths).ensureInitialized();
    const vault = new KeychainVault(paths.secretsFile, createTestCipher());

    const tavily = MCP_PRESETS.find((p) => p.id === "tavily")!;
    const reference = tavily.keyTarget.template.replace("{key}", `keychain:${presetSecretName("tavily")}`);
    upsertMcpServerEntry(paths, "tavily", { enabled: true, url: tavily.url!, headers: { Authorization: reference } });

    // No key saved yet: the server is left out with the reason, not started with a placeholder.
    const before = await buildPiLoadedMcpConfig(collectConfiguredMcpEntries(paths, new ConfigStore(paths)), vault);
    expect(before.servers).toHaveLength(0);
    expect(before.errors.join(" ")).toMatch(/keychain:/u);

    await vault.setSecret(presetSecretName("tavily"), "tvly-real-key");
    const after = await buildPiLoadedMcpConfig(collectConfiguredMcpEntries(paths, new ConfigStore(paths)), vault);
    expect(after.errors).toEqual([]);
    expect(after.servers).toHaveLength(1);
    const server = after.servers[0]!;
    expect("url" in server.config && server.config.url).toBe("https://mcp.tavily.com/mcp/");
    // Resolved for the handshake, so what reaches the service is the key itself.
    const headers = "headers" in server.config ? server.config.headers : undefined;
    expect(headers?.Authorization).toBe("Bearer tvly-real-key");

    // The file on disk still holds the reference only.
    const onDisk = join(homeDir, ".jinn", "pi", "mcp.json");
    const raw = readFileSync(paths.piMcpFile, "utf8");
    expect(raw).toContain("keychain:mcp:tavily:key");
    expect(raw).not.toContain("tvly-real-key");
    // And the key is redacted from anything that echoes it.
    expect(await vault.redactSecrets("Authorization: Bearer tvly-real-key")).not.toContain("tvly-real-key");
  });

  it("lists what is stored, and an edit through the same entry replaces it", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "jinn-mcp-home-"));
    tempDirs.push(homeDir);
    const paths = resolveJinnPaths({ homeDir, userDataDir: join(homeDir, "data") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();
    upsertMcpServerEntry(paths, "exa", { enabled: true, url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": "keychain:mcp:exa:key" } });
    const listed = collectConfiguredMcpEntries(paths, configStore);
    expect(listed.map((entry) => entry.id)).toEqual(["exa"]);
    expect(listed[0]?.config.headers?.["x-api-key"]).toBe("keychain:mcp:exa:key");

    upsertMcpServerEntry(paths, "exa", { enabled: false, url: "https://mcp.exa.ai/mcp", headers: { "x-api-key": "keychain:mcp:exa:key" } });
    expect(collectConfiguredMcpEntries(paths, configStore)[0]?.config.enabled).toBe(false);
  });

  it("gives every preset its own Keychain entry and a complete configuration", () => {
    const names = new Set<string>();
    const ids = new Set<string>();
    for (const preset of MCP_PRESETS) {
      ids.add(preset.id);
      names.add(presetSecretName(preset.id));
      expect(preset.keyTarget.template).toContain("{key}");
      expect(preset.transport === "remote" ? preset.url : preset.command).toBeTruthy();
      expect(preset.keyTarget.name.length).toBeGreaterThan(0);
    }
    expect(names.size).toBe(MCP_PRESETS.length);
    for (const expected of ["tavily", "exa", "brave", "firecrawl", "stripe", "notion", "github"]) {
      expect(ids.has(expected)).toBe(true);
    }
  });

  it("preserves exposure, description, and per-tool toolExposure across server edits", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "jinn-mcp-edit-"));
    tempDirs.push(homeDir);
    const paths = resolveJinnPaths({ homeDir, userDataDir: join(homeDir, "data") });
    const configStore = new ConfigStore(paths);
    configStore.ensureInitialized();

    upsertMcpServerEntry(paths, "stripe", {
      enabled: true,
      url: "https://mcp.stripe.com",
      exposure: "direct",
      description: "Stripe 账务与订阅",
      toolExposure: { refund_payment: "hidden" },
    });

    const existing = collectConfiguredMcpEntries(paths, configStore)[0]!.config;
    upsertMcpServerEntry(paths, "stripe", {
      ...existing,
      url: "https://mcp.stripe.com/v2",
    });

    const updated = collectConfiguredMcpEntries(paths, configStore)[0]!.config;
    expect(updated.url).toBe("https://mcp.stripe.com/v2");
    expect(updated.exposure).toBe("direct");
    expect(updated.description).toBe("Stripe 账务与订阅");
    expect(updated.toolExposure).toEqual({ refund_payment: "hidden" });
  });
});

describe("Skill collisions: a same-named skill that is left out is named on the one that won", () => {
  it("lists the losing paths on the winner and leaves skills without a collision as they are", async () => {
    const { withSkillCollisions } = await import("../src/main/pi/skillOrigins");
    const skills = [
      { name: "pdf", path: "/home/.jinn/skills/pdf/SKILL.md" },
      { name: "xlsx", path: "/home/.jinn/skills/xlsx/SKILL.md" },
    ];
    const diagnostics = [
      { type: "warning", message: "front matter missing a description", path: "/home/.jinn/skills/xlsx/SKILL.md" },
      { type: "collision", message: 'name "pdf" collision', path: "/home/.agents/skills/pdf/SKILL.md", collision: { resourceType: "skill", name: "pdf", winnerPath: "/home/.jinn/skills/pdf/SKILL.md", loserPath: "/home/.agents/skills/pdf/SKILL.md" } },
      { type: "collision", message: 'name "pdf" collision', collision: { name: "pdf", winnerPath: "/home/.jinn/skills/pdf/SKILL.md", loserPath: "/home/.claude/skills/pdf/SKILL.md" } },
    ];
    const listed = withSkillCollisions(skills, diagnostics);
    expect(listed[0]?.hides).toEqual(["/home/.agents/skills/pdf/SKILL.md", "/home/.claude/skills/pdf/SKILL.md"]);
    expect(listed[1]).toBe(skills[1]);
  });
});
