/**
 * Declarative extension configuration panels: the fields an extension asks the host to show, and the
 * actions it offers from them. Part of the contract `index.ts` re-exports; nothing here has a runtime footprint.
 */

export type ExtensionConfigFieldType = "text" | "secret" | "boolean" | "select";

export interface ExtensionConfigFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface ExtensionConfigFieldVisibility {
  readonly fieldKey: string;
  readonly equals: string | boolean;
}

export interface ExtensionConfigField {
  readonly key: string;
  readonly label: string;
  readonly type: ExtensionConfigFieldType;
  readonly description?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  /** Optional UI grouping label (e.g. "数据源选择" / "到点自动触发"). */
  readonly section?: string;
  /** Optional conditional visibility rule evaluated against current panel values. */
  readonly visibleWhen?: ExtensionConfigFieldVisibility;
  /** When type === "secret", stored in Keychain under this name instead of plaintext config. */
  readonly secretName?: string;
  readonly options?: readonly ExtensionConfigFieldOption[];
}

export interface ExtensionConfigAction {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly variant?: "default" | "secondary" | "destructive";
}

export interface ExtensionConfigPanelStatus {
  readonly summary: string;
  readonly connected?: boolean;
  readonly values: Readonly<Record<string, string | boolean>>;
  /** Keys of secret fields that currently have a non-empty value stored in Keychain. */
  readonly configuredSecrets: readonly string[];
  readonly secretStatusUnavailable?: boolean;
  /** Optional runtime-discovered select options keyed by field.key (e.g. calendars/lists). */
  readonly dynamicOptions?: Readonly<Record<string, readonly ExtensionConfigFieldOption[]>>;
}

export interface ExtensionConfigPanelSnapshot {
  readonly extensionId: string;
  readonly title: string;
  readonly description: string;
  readonly fields: readonly ExtensionConfigField[];
  readonly actions: readonly ExtensionConfigAction[];
  readonly status: ExtensionConfigPanelStatus;
}

export interface ExtensionConfigActionResult {
  readonly ok: boolean;
  readonly message: string;
  /** A combined save/action persisted the form even if the action itself failed. */
  readonly configurationSaved?: boolean;
  /** Optional structured result for a domain-owned, read-only management view. */
  readonly data?: unknown;
}

export interface ExtensionConfigRegistration {
  readonly extensionId: string;
  readonly title: string;
  readonly description: string;
  readonly fields: readonly ExtensionConfigField[];
  readonly actions: readonly ExtensionConfigAction[];
  getStatus(): Promise<ExtensionConfigPanelStatus>;
  saveValues?(values: Readonly<Record<string, string | boolean>>): Promise<ExtensionConfigActionResult>;
  runAction?(
    actionId: string,
    values?: Readonly<Record<string, string | boolean>>,
  ): Promise<ExtensionConfigActionResult>;
}

/** Optional app-scoped service; the host coordinates timing, the package owns implementation. */
export interface ExtensionLifecycle {
  isEnabled(): Promise<boolean>;
  start(signal: AbortSignal): Promise<ExtensionConfigActionResult>;
  stop(): Promise<ExtensionConfigActionResult>;
  status(): Promise<ExtensionConfigActionResult>;
}
export type ExtensionLifecycleAction = "reconcile" | "start" | "stop" | "status";
