import type { ModelInput, ModelRef, ProviderInput } from "@shared/providers";
import type { ProviderManager } from "../providers/providerManager";
import type { ProviderOAuthService } from "../providers/providerOAuthService";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface ProviderIpcDeps {
  readonly providerManager: ProviderManager;
  readonly providerOAuthService: ProviderOAuthService;
}

/** Provider catalog, key vault, and Pi native OAuth login IPC handlers. */
export function registerProviderIpcHandlers(deps: ProviderIpcDeps, handle: TrustedIpcHandle): void {
  const { providerManager, providerOAuthService } = deps;
  handle("jinn:providers:list", () => providerManager.listProviders());
  handle("jinn:providers:detail", (_event, providerId: string) =>
    providerManager.getProviderDetail(providerId),
  );
  handle("jinn:providers:create", (_event, input: ProviderInput) =>
    providerManager.createCustomProvider(input),
  );
  handle("jinn:providers:update", (_event, providerId: string, patch: Partial<Omit<ProviderInput, "id">>) =>
    providerManager.updateCustomProvider(providerId, patch),
  );
  handle("jinn:providers:delete", (_event, providerId: string) =>
    providerManager.deleteCustomProvider(providerId),
  );
  handle("jinn:providers:setKey", (_event, providerId: string, apiKey: string) =>
    providerManager.setProviderApiKey(providerId, apiKey),
  );
  handle("jinn:providers:clearKey", (_event, providerId: string) =>
    providerManager.clearProviderApiKey(providerId),
  );
  handle("jinn:providers:listEnabled", () => providerManager.listEnabledModels());
  handle("jinn:providers:enableModel", (_event, ref: ModelRef) =>
    providerManager.enableModel(ref),
  );
  handle("jinn:providers:disableModel", (_event, ref: ModelRef) =>
    providerManager.disableModel(ref),
  );
  handle("jinn:providers:setProviderEnabled", (_event, providerId: string, enabled: boolean) =>
    providerManager.setProviderEnabled(providerId, enabled),
  );
  handle("jinn:providers:addModel", (_event, providerId: string, input: ModelInput) =>
    providerManager.addModel(providerId, input),
  );
  handle("jinn:providers:deleteModel", (_event, providerId: string, modelId: string) =>
    providerManager.deleteModel(providerId, modelId),
  );
  handle("jinn:providers:setModelAcceptsImage", (_event, providerId: string, modelId: string, acceptsImage: boolean) =>
    providerManager.setModelAcceptsImage(providerId, modelId, acceptsImage),
  );
  handle("jinn:providers:refreshModels", (_event, providerId: string) =>
    providerManager.refreshProviderModels(providerId),
  );
  handle("jinn:providers:test", (_event, providerId: string) =>
    providerManager.testProviderConnection(providerId),
  );
  handle("jinn:providers:startOAuth", (_event, providerId: string) =>
    providerOAuthService.startLogin(providerId),
  );
  handle("jinn:providers:submitOAuthPrompt", (_event, sessionId: string, promptId: string, value: string) => {
    providerOAuthService.submitPrompt(sessionId, promptId, value);
  });
  handle("jinn:providers:cancelOAuth", (_event, providerId: string) => {
    providerOAuthService.cancelLogin(providerId);
  });
  handle("jinn:providers:getOAuthState", (_event, providerId: string) =>
    providerOAuthService.getState(providerId),
  );
  handle("jinn:providers:logout", (_event, providerId: string) =>
    providerOAuthService.logout(providerId),
  );
  handle("jinn:providers:openOAuthUrl", (_event, url: string) =>
    providerOAuthService.openUrl(url),
  );
  handle("jinn:providers:vaultStatus", () => providerManager.getVaultStatus());
  handle("jinn:providers:retryVaultUnlock", () => providerManager.retryVaultUnlock(true));
}
