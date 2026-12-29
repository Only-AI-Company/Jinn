import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ConfigStore } from "../src/main/storage/configStore";
import type { JinnPaths } from "../src/main/storage/paths";
import type { KeychainVault } from "../src/main/storage/vault";
import type { OAuthLoopbackService } from "../src/main/storage/oauthLoopbackService";
import { ConfiguredMcpBroker } from "../src/main/pi/mcpBroker";

function makeBroker(mcpServers: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "jinn-mcp-broker-"));
  const paths = {
    mcpServersFile: join(dir, "legacy-mcp.json"),
    piSettingsFile: join(dir, "settings.json"),
    piMcpFile: join(dir, "mcp.json"),
  } as unknown as JinnPaths;
  const configStore = {
    readPiSettings: () => ({ mcpServers }),
  } as unknown as ConfigStore;
  const vault = {} as KeychainVault;
  const oauth = {} as OAuthLoopbackService;
  return {
    dir,
    broker: new ConfiguredMcpBroker(paths, configStore, vault, oauth),
  };
}

describe("ConfiguredMcpBroker", () => {
  it("refuses an unknown server id before opening any transport", async () => {
    const { dir, broker } = makeBroker({});
    try {
      await expect(broker.listTools("not-configured")).rejects.toThrow(/不存在或未启用/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses disabled configured servers", async () => {
    const { dir, broker } = makeBroker({
      t3: { url: "https://example.invalid/mcp", enabled: false },
    });
    try {
      await expect(broker.listTools("t3")).rejects.toThrow(/不存在或未启用/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not launch a configured stdio command through the runtime broker", async () => {
    const { dir, broker } = makeBroker({
      t3: { command: "must-not-run", args: [], enabled: true },
    });
    try {
      await expect(broker.listTools("t3")).rejects.toThrow(/不会启动任意本地命令/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
