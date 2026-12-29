import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { EnabledModelsStore } from "../src/main/providers/enabledModelsStore";
import { listModelCatalog } from "../src/main/providers/modelCatalog";
import { ProviderManager } from "../src/main/providers/providerManager";
import { CredentialVault } from "../src/main/storage/credentialVault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { cleanupTempDirs, createMemoryProtector, makeTempDir } from "./helpers/vaultTestKit";

/**
 * A provider switched off is hidden from the model picker and nothing else: its key, its models,
 * the models switched on and the runtime registration all stay, for a custom service and a
 * built-in one alike.
 */

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  cleanupTempDirs();
});

const CUSTOM = "custom-gateway";
const BUILTIN = "file-provider";
const ENABLED_MODELS = [
  { providerId: CUSTOM, modelId: "gateway-model" },
  { providerId: BUILTIN, modelId: "from-file" },
];

interface Profile {
  readonly userData: string;
  readonly vault: CredentialVault;
  readonly manager: ProviderManager;
  readonly runtime: ModelRuntime;
}

/** A profile with one custom service (with a key) and one the models file defines, each with a model switched on. */
async function makeProfile(prefix: string): Promise<Profile> {
  const home = makeTempDir(prefix);
  const userData = join(home, "data");
  mkdirSync(userData, { recursive: true });
  // Where the Pi command line would keep its files, pointed at so the test can see anything landing there.
  process.env.PI_CODING_AGENT_DIR = join(home, "pi-agent");

  writeFileSync(
    join(userData, "pi-models.json"),
    JSON.stringify({
      providers: {
        [BUILTIN]: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          models: [{ id: "from-file", name: "From File", contextWindow: 321_000 }],
        },
      },
    }),
  );
  writeFileSync(
    join(userData, "providers.json"),
    JSON.stringify({
      providers: [
        {
          id: CUSTOM,
          name: "自定义网关",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:2/v1",
          authMode: "api-key",
          models: [{ id: "gateway-model", name: "Gateway Model" }],
        },
      ],
    }),
  );
  writeFileSync(join(userData, "enabled-models.json"), JSON.stringify({ models: ENABLED_MODELS, customSeeded: true }));

  const vault = new CredentialVault(userData, createMemoryProtector());
  await vault.initialize({ createIfMissing: true, allowUserInteraction: false });
  const manager = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
  await manager.setProviderApiKey(CUSTOM, "sk-test-gateway-secret-000000");
  const runtime = await manager.ensureRuntime();
  return { userData, vault, manager, runtime };
}

function enabledOfFile(userData: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(userData, "enabled-models.json"), "utf8")) as Record<string, unknown>;
}

const isOurs = (providerId: string): boolean => providerId === CUSTOM || providerId === BUILTIN;

/** For the profile's two services: provider id → whether the interface says it is on. Pi's own built-in services are left out. */
async function serviceSwitches(manager: ProviderManager): Promise<Record<string, boolean | undefined>> {
  return Object.fromEntries((await manager.listProviders()).filter((p) => isOurs(p.id)).map((p) => [p.id, p.enabled]));
}

/** For the profile's two services: provider id → whether the picker may list it. */
async function pickerSwitches(manager: ProviderManager): Promise<Record<string, boolean | undefined>> {
  const catalog = await listModelCatalog(manager);
  return Object.fromEntries(catalog.filter((m) => isOurs(m.provider)).map((m) => [m.provider, m.providerEnabled]));
}

describe("A provider switched off is hidden from the picker and nothing else", () => {
  it("reads a configuration from before the switch existed as every provider on, and writes nothing", async () => {
    const { userData, manager } = await makeProfile("jinn-provider-switch-old-");
    const before = readFileSync(join(userData, "enabled-models.json"), "utf8");

    expect(await serviceSwitches(manager)).toEqual({
      [CUSTOM]: true,
      [BUILTIN]: true,
    });
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: true, [BUILTIN]: true });
    expect(readFileSync(join(userData, "enabled-models.json"), "utf8")).toBe(before);
  });

  it("hides a custom service from the picker while its key, models, switched-on models and runtime stay", async () => {
    const { userData, manager, runtime } = await makeProfile("jinn-provider-switch-custom-");
    const providersJsonBefore = readFileSync(join(userData, "providers.json"), "utf8");
    const enabledModelsBefore = await manager.listEnabledModels();

    await manager.setProviderEnabled(CUSTOM, false);

    // On disk: the list of switched-off providers was added, and that is all that changed.
    expect(enabledOfFile(userData)).toEqual({ models: [...enabledModelsBefore], disabledProviders: [CUSTOM], customSeeded: true });
    expect(readFileSync(join(userData, "providers.json"), "utf8")).toBe(providersJsonBefore);

    // What the interface reads: the service and its model are marked off, the other one is untouched.
    const providers = await manager.listProviders();
    expect(providers.find((p) => p.id === CUSTOM)).toMatchObject({
      enabled: false,
      hasApiKey: true,
      modelCount: 1,
      enabledModelCount: 1,
      baseUrl: "http://127.0.0.1:2/v1",
    });
    expect(await serviceSwitches(manager)).toEqual({ [CUSTOM]: false, [BUILTIN]: true });
    expect(await manager.getProviderDetail(CUSTOM)).toMatchObject({ enabled: false, hasApiKey: true, readonly: false });
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: false, [BUILTIN]: true });
    expect((await listModelCatalog(manager)).find((m) => m.provider === CUSTOM)).toMatchObject({
      enabled: true,
      providerEnabled: false,
      hasAuth: true,
    });

    // What runs: the key, the model and its registration are all still there.
    expect(runtime.hasConfiguredAuth(CUSTOM)).toBe(true);
    expect(runtime.getModel(CUSTOM, "gateway-model")?.name).toBe("Gateway Model");
    expect(await manager.listEnabledModels()).toEqual(enabledModelsBefore);
  });

  it("does the same for a service the models file defines, which has no row of its own", async () => {
    const { manager, runtime } = await makeProfile("jinn-provider-switch-builtin-");

    await manager.setProviderEnabled(BUILTIN, false);

    expect((await manager.listProviders()).find((p) => p.id === BUILTIN)).toMatchObject({ source: "builtin", enabled: false });
    expect((await manager.getProviderDetail(BUILTIN))?.enabled).toBe(false);
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: true, [BUILTIN]: false });
    expect(runtime.getModel(BUILTIN, "from-file")?.name).toBe("From File");
  });

  it("lists a service again once it is switched back on, and leaves no empty list behind", async () => {
    const { userData, manager } = await makeProfile("jinn-provider-switch-back-");

    await manager.setProviderEnabled(CUSTOM, false);
    await manager.setProviderEnabled(BUILTIN, false);
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: false, [BUILTIN]: false });

    await manager.setProviderEnabled(CUSTOM, true);
    expect(enabledOfFile(userData)).toEqual({ models: ENABLED_MODELS, disabledProviders: [BUILTIN], customSeeded: true });
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: true, [BUILTIN]: false });

    await manager.setProviderEnabled(BUILTIN, true);
    expect(enabledOfFile(userData)).toEqual({ models: ENABLED_MODELS, customSeeded: true });
    expect(await pickerSwitches(manager)).toEqual({ [CUSTOM]: true, [BUILTIN]: true });
  });

  it("keeps the list through the other writes to the file, and forgets a service that is deleted", async () => {
    const { userData, manager } = await makeProfile("jinn-provider-switch-keep-");

    await manager.setProviderEnabled(BUILTIN, false);
    await manager.setProviderEnabled(CUSTOM, false);
    await manager.disableModel({ providerId: BUILTIN, modelId: "from-file" });
    await manager.enableModel({ providerId: BUILTIN, modelId: "from-file" });
    expect(enabledOfFile(userData)).toEqual({ models: ENABLED_MODELS, disabledProviders: [BUILTIN, CUSTOM], customSeeded: true });

    await manager.deleteCustomProvider(CUSTOM);
    expect(enabledOfFile(userData)).toEqual({
      models: [ENABLED_MODELS[1]],
      disabledProviders: [BUILTIN],
      customSeeded: true,
    });
    const left = await manager.listProviders();
    expect(left.some((p) => p.id === CUSTOM)).toBe(false);
    expect(left.find((p) => p.id === BUILTIN)?.enabled).toBe(false);
  });

  it("is still as it was left when the app starts again", async () => {
    const { userData, vault, manager } = await makeProfile("jinn-provider-switch-restart-");
    await manager.setProviderEnabled(BUILTIN, false);

    const again = new ProviderManager(userData, vault, new VaultCredentialStore(userData, vault));
    expect((await again.listProviders()).find((p) => p.id === BUILTIN)?.enabled).toBe(false);
    expect(await pickerSwitches(again)).toEqual({ [CUSTOM]: true, [BUILTIN]: false });
  });

  it("refuses a service that does not exist, and writes nothing for one already as asked", async () => {
    const { userData, manager } = await makeProfile("jinn-provider-switch-refuse-");
    const before = readFileSync(join(userData, "enabled-models.json"), "utf8");

    await expect(manager.setProviderEnabled("no-such-provider", false)).rejects.toThrow("未找到服务商");
    await manager.setProviderEnabled(CUSTOM, true);
    expect(readFileSync(join(userData, "enabled-models.json"), "utf8")).toBe(before);
  });
});

describe("The store behind the switch", () => {
  it("reads blanks, repeats and a malformed list as far as it can", () => {
    const userData = makeTempDir("jinn-provider-switch-store-");
    const file = join(userData, "enabled-models.json");

    writeFileSync(file, JSON.stringify({ models: [], disabledProviders: [" a ", "a", "", 7, "b"] }));
    expect(new EnabledModelsStore(userData).listDisabledProviders()).toEqual(["a", "b"]);

    writeFileSync(file, JSON.stringify({ models: [], disabledProviders: "a" }));
    expect(new EnabledModelsStore(userData).listDisabledProviders()).toEqual([]);
  });

  it("refuses an empty service id without touching the file", async () => {
    const userData = makeTempDir("jinn-provider-switch-empty-");
    const store = new EnabledModelsStore(userData);
    const file = join(userData, "enabled-models.json");
    const before = readFileSync(file, "utf8");

    await expect(store.setProviderEnabled("   ", false)).rejects.toThrow("服务商标识不能为空");
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});
