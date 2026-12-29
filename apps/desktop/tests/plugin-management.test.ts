import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ManagedExtensionInfo } from "../src/shared/domain";
import type { ExtensionConfigPanelSnapshot, InboxSourceStatus } from "../src/shared/hostBridge";
import { buildExtensionDetail } from "../src/main/pi/extensionDetail";
import { buildExtensionListing } from "../src/main/pi/extensionListing";
import { ExtensionManager } from "../src/main/pi/extensionManager";
import { readPackageMeta } from "../src/main/pi/extensionSources";
import { ConfigStore } from "../src/main/storage/configStore";
import { resolveJinnPaths } from "../src/main/storage/paths";

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function packageDir(manifest: Readonly<Record<string, unknown>>): string {
  const dir = tempDir("jinn-plugin-pkg-");
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest), "utf8");
  return dir;
}

afterEach(() => {
  delete process.env.PI_OFFLINE;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("plugin metadata", () => {
  it("reads what a package says about itself, including the host facets it may use", () => {
    const dir = packageDir({
      name: "@acme/pi-ext-x",
      version: "1.2.3",
      description: "Does the thing",
      author: { name: "Ada" },
      homepage: "https://example.com/x",
      license: "MIT",
      keywords: ["search", "mail"],
      pi: { extensions: ["./src/index.ts"] },
      jinn: { hostFacets: ["inbox", "secrets"] },
    });
    expect(readPackageMeta(dir)).toEqual({
      name: "@acme/pi-ext-x",
      displayName: null,
      version: "1.2.3",
      isPiPackage: true,
      description: "Does the thing",
      author: "Ada",
      homepage: "https://example.com/x",
      license: "MIT",
      keywords: ["search", "mail"],
      hostFacets: ["inbox", "secrets"],
      runtimeExtensionPath: null,
    });
  });

  it("falls back to the repository when there is no homepage, and reads nothing as null", () => {
    const withRepo = packageDir({
      name: "plain",
      repository: { type: "git", url: "https://github.com/acme/plain.git" },
    });
    expect(readPackageMeta(withRepo).homepage).toBe("https://github.com/acme/plain.git");
    expect(readPackageMeta(withRepo)).toMatchObject({
      description: "",
      author: null,
      license: null,
      keywords: [],
      hostFacets: [],
      isPiPackage: false,
    });
    expect(readPackageMeta(join(tempDir("jinn-no-package-"), "missing"))).toMatchObject({
      name: "missing",
      version: null,
      description: "",
      hostFacets: [],
    });
  });
});

describe("the plugin listing", () => {
  const emptyInput = {
    localExtensions: [],
    extensions: [],
    errors: [],
    warnings: [],
    installFailures: new Map<string, string>(),
    skills: [],
    mcpEntries: [],
    mcpConfigErrors: [],
    mcpProbes: new Map(),
  };

  it("carries a community package's metadata, path and install source", () => {
    const root = packageDir({ name: "@acme/x", version: "1.0.0", description: "Third party" });
    const listing = buildExtensionListing({
      ...emptyInput,
      packages: [
        {
          id: "npm:@acme/x",
          sourceKind: "community-package",
          locked: false,
          enabled: true,
          configured: true,
          root,
        },
      ],
    });
    expect(listing.items[0]).toMatchObject({
      name: "@acme/x",
      description: "Third party",
      installedPath: root,
      installSource: "npm:@acme/x",
      // Third-party code gets no host facets, whatever its manifest says.
      hostFacets: [],
    });
  });

  it("shows the host facets only for packages inside the app's own boundary", () => {
    const root = packageDir({ name: "@jinn/pi-ext-y", jinn: { hostFacets: ["inbox", "ui"] } });
    const listing = buildExtensionListing({
      ...emptyInput,
      packages: [
        {
          id: root,
          sourceKind: "official-optional",
          locked: false,
          enabled: true,
          configured: true,
          root,
        },
      ],
    });
    expect(listing.items[0]?.hostFacets).toEqual(["inbox", "ui"]);
    expect(listing.items[0]?.installSource).toBeNull();
  });
});

describe("the plugin detail", () => {
  const info: ManagedExtensionInfo = {
    id: "npm:@acme/x",
    name: "@acme/x",
    sourceKind: "community-package",
    enabled: true,
    configured: true,
    locked: false,
    version: "1.0.0",
    tools: ["t1"],
    skills: ["s1"],
    status: "ready",
    errorMessage: null,
    installedPath: "/plugins/acme",
    installSource: "npm:@acme/x",
    hostFacets: [],
  };
  const inboxSource: InboxSourceStatus = {
    id: "feed",
    name: "Feed",
    description: "",
    extensionId: "@acme/x",
    sourceExtensionId: "ext:acme-x",
    connected: true,
    accountSummary: "one",
    lastSyncAt: null,
    errorMessage: null,
    connectFields: [],
    available: true,
  };
  const configPanel: ExtensionConfigPanelSnapshot = {
    extensionId: "@acme/x",
    title: "Config",
    description: "",
    fields: [],
    actions: [],
    status: { summary: "", values: {}, configuredSecrets: [] },
  };

  it("keeps only this plugin's tools, skills, inbox source and config panel", () => {
    const detail = buildExtensionDetail({
      info,
      tools: [
        { name: "t1", label: "Tool one", description: "Does t1", extensionId: "@acme/x" },
        { name: "other", label: "Other", description: "", extensionId: "@other/x" },
      ],
      skills: [
        { name: "s1", source: "package", path: "/plugins/acme/skills/s1", description: "Skill one", origin: "jinn" },
        { name: "s2", source: "package", path: "/elsewhere/skills/s2", description: "", origin: "jinn" },
      ],
      inboxSources: [inboxSource],
      configPanels: [configPanel],
    });
    expect(detail.tools.map((tool) => tool.name)).toEqual(["t1"]);
    expect(detail.skills.map((skill) => skill.name)).toEqual(["s1"]);
    expect(detail.inboxSource?.id).toBe("feed");
    expect(detail.configPanel?.title).toBe("Config");
    expect(detail.installedPath).toBe("/plugins/acme");
    expect(detail.installSource).toBe("npm:@acme/x");
  });
});

describe("managing local extension files", () => {
  it("deletes a file inside ~/.jinn/extensions and drops it from the listing", async () => {
    const root = tempDir("jinn-plugin-local-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    mkdirSync(paths.extensionsDir, { recursive: true });
    const file = join(paths.extensionsDir, "local-echo.ts");
    writeFileSync(file, "export default function () {}\n", "utf8");
    const manager = new ExtensionManager(paths, new ConfigStore(paths));
    await manager.reload({ probeMcp: false });
    const row = manager.listExtensions().find((entry) => entry.sourceKind === "local-extension");
    expect(row).toBeDefined();

    const result = await manager.deleteLocalExtension(row!.id);
    expect(existsSync(file)).toBe(false);
    expect(result.extensions.some((entry) => entry.id === row!.id)).toBe(false);
    expect(result.messages[0]).toContain("已删除");
  });

  it("refuses a path that is not a local extension", async () => {
    const root = tempDir("jinn-plugin-local-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    const manager = new ExtensionManager(paths, new ConfigStore(paths));
    await manager.reload({ probeMcp: false });
    await expect(manager.deleteLocalExtension("/tmp/not-a-local-extension.ts")).rejects.toThrow(
      /只有本地扩展文件/,
    );
  });
});

describe("uninstalling and checking updates", () => {
  it("refuses to uninstall a built-in or a local extension", async () => {
    const root = tempDir("jinn-plugin-uninstall-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    mkdirSync(paths.extensionsDir, { recursive: true });
    writeFileSync(join(paths.extensionsDir, "local-echo.ts"), "export default function () {}\n", "utf8");
    const manager = new ExtensionManager(paths, new ConfigStore(paths));
    await manager.reload({ probeMcp: false });
    const builtin = manager.listExtensions().find((entry) => entry.sourceKind === "jinn-builtin");
    const local = manager.listExtensions().find((entry) => entry.sourceKind === "local-extension");
    await expect(manager.uninstallPackage(builtin!.id)).rejects.toThrow(/内置/);
    await expect(manager.uninstallPackage(local!.id)).rejects.toThrow(/只有从 npm 或 Git/);
  });

  it("checks nothing while Pi is offline", async () => {
    const root = tempDir("jinn-plugin-offline-");
    const paths = resolveJinnPaths({ homeDir: join(root, "home"), userDataDir: join(root, "userData") });
    const manager = new ExtensionManager(paths, new ConfigStore(paths));
    await manager.reload({ probeMcp: false });
    process.env.PI_OFFLINE = "1";
    const check = await manager.checkPluginUpdates();
    expect(check.offline).toBe(true);
    expect(check.updates).toEqual([]);
  });
});
