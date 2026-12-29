import { SessionManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ExtensionManager } from "../../src/main/pi/extensionManager";
import { SessionFactory } from "../../src/main/pi/sessionFactory";
import { configToPiModel } from "../../src/main/providers/providerModelAdapter";
import type { ConfigStore } from "../../src/main/storage/configStore";
import type { JinnPaths } from "../../src/main/storage/paths";

/** A session factory with a stand-in model: sessions built the way the app builds them. */
export function seamFactory(paths: JinnPaths, configStore: ConfigStore, extManager: ExtensionManager): SessionFactory {
  return new SessionFactory({
    paths,
    configStore,
    providerManager: {
      ensureRuntime: async () =>
        ({
          getModel: () =>
            configToPiModel({ id: "seam-model", name: "Seam Model" }, "custom-gw", "openai-completions", "https://api.example.com/v1"),
        }) as unknown as ModelRuntime,
    },
    extensionManager: extManager,
    registerMapping: () => undefined,
  });
}
