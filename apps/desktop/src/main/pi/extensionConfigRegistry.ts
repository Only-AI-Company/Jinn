import type {
  ExtensionConfigActionResult,
  ExtensionConfigPanelSnapshot,
  ExtensionConfigRegistration,
} from "@shared/hostBridge";

/**
 * Generic registry for declarative extension UI configuration panels & actions.
 *
 * Host Core never hardcodes plugin-specific settings forms: any Pi package or local
 * extension can register a schema (`fields` + `actions`) via `HostBridge.ui.registerExtensionConfig`,
 * and Settings -> 插件 renders it automatically.
 */
export class ExtensionConfigRegistry {
  private readonly panels = new Map<string, ExtensionConfigRegistration>();
  private readonly owners = new Map<string, string>();

  constructor(private readonly reload?: () => Promise<unknown>) {}

  private async afterSave(result: ExtensionConfigActionResult): Promise<ExtensionConfigActionResult> {
    try {
      await this.reload?.();
      return result;
    } catch {
      console.warn("[Jinn] Failed to refresh extensions after saving configuration");
      return {
        ...result, ok: false, configurationSaved: true,
        message: result.message + " 配置已保存，但扩展刷新失败。请重新加载扩展，无需重新填写密钥。",
      };
    }
  }

  register(registration: ExtensionConfigRegistration, ownerExtensionId?: string): void {
    const id = registration.extensionId.trim();
    if (!id) throw new Error("Extension config registration requires a non-empty extensionId.");
    const owner = ownerExtensionId?.trim() || id;
    const prior = this.panels.get(id);
    const priorOwner = this.owners.get(id);
    if (prior) {
      if (priorOwner && owner && priorOwner !== owner) {
        throw new Error(`扩展配置 ID「${id}」已由扩展「${priorOwner}」注册，扩展「${owner}」不能覆盖它。`);
      }
      const priorShape = JSON.stringify({ title: prior.title, description: prior.description, fields: prior.fields, actions: prior.actions });
      const nextShape = JSON.stringify({ title: registration.title, description: registration.description, fields: registration.fields, actions: registration.actions });
      if (priorShape !== nextShape) throw new Error(`扩展配置 ID「${id}」已由另一份不兼容的注册声明占用。`);
      // Pi loads extensions once for app listings and again in isolated sessions. Keep the
      // app-level registration; a session entrypoint must not replace its callbacks globally.
      return;
    }
    this.panels.set(id, registration);
    this.owners.set(id, owner);
  }

  unregister(extensionId: string, ownerExtensionId?: string): void {
    const owner = ownerExtensionId?.trim();
    const priorOwner = this.owners.get(extensionId);
    if (owner && priorOwner && priorOwner !== owner) {
      throw new Error(`扩展配置 ID「${extensionId}」属于扩展「${priorOwner}」，扩展「${owner}」不能注销它。`);
    }
    this.panels.delete(extensionId);
    this.owners.delete(extensionId);
  }

  clear(): void {
    this.panels.clear();
    this.owners.clear();
  }

  async listSnapshots(): Promise<readonly ExtensionConfigPanelSnapshot[]> {
    const entries = Array.from(this.panels.values());
    const snapshots = await Promise.all(
      entries.map(async (entry): Promise<ExtensionConfigPanelSnapshot> => {
        try {
          const status = await entry.getStatus();
          return {
            extensionId: entry.extensionId,
            title: entry.title,
            description: entry.description,
            fields: entry.fields,
            actions: entry.actions,
            status,
          };
        } catch (err) {
          return {
            extensionId: entry.extensionId,
            title: entry.title,
            description: entry.description,
            fields: entry.fields,
            actions: entry.actions,
            status: {
              summary: err instanceof Error ? err.message : "读取配置状态失败",
              connected: false,
              values: {},
              configuredSecrets: [],
              secretStatusUnavailable: true,
            },
          };
        }
      }),
    );
    return snapshots.sort((a, b) => a.extensionId.localeCompare(b.extensionId));
  }

  async saveValues(
    extensionId: string,
    values: Readonly<Record<string, string | boolean>>,
  ): Promise<ExtensionConfigActionResult> {
    const panel = this.panels.get(extensionId);
    if (!panel) {
      return { ok: false, message: `未找到扩展 '${extensionId}' 的配置面板。` };
    }
    if (!panel.saveValues) {
      return { ok: false, message: `扩展 '${extensionId}' 未声明可保存配置。` };
    }
    const result = await panel.saveValues(values);
    return result.ok || result.configurationSaved ? this.afterSave(result) : result;
  }

  async runAction(
    extensionId: string,
    actionId: string,
    values?: Readonly<Record<string, string | boolean>>,
  ): Promise<ExtensionConfigActionResult> {
    const panel = this.panels.get(extensionId);
    if (!panel) {
      return { ok: false, message: `未找到扩展 '${extensionId}' 的配置面板。` };
    }
    if (!panel.runAction) {
      return { ok: false, message: `扩展 '${extensionId}' 不支持动作 '${actionId}'。` };
    }
    const result = await panel.runAction(actionId, values);
    return result.configurationSaved ? this.afterSave(result) : result;
  }
}
