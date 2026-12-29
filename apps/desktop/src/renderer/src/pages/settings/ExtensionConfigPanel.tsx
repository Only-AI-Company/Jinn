import { KeyRound, Loader2, Save } from "lucide-react";
import { useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ExtensionConfigPanelSnapshot } from "@shared/hostBridge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { getJinnApi } from "@/lib/bridge";

interface ExtensionConfigPanelProps {
  readonly panel: ExtensionConfigPanelSnapshot;
  readonly onUpdated: () => Promise<void>;
}

/**
 * Generic schema-driven configuration & action panel rendered for ANY Pi extension
 * that registers via `HostBridge.ui.registerExtensionConfig(...)`.
 *
 * Zero plugin-specific UI code in Host; secrets are stored encrypted in Keychain.
 */
export function ExtensionConfigPanel({ panel, onUpdated }: ExtensionConfigPanelProps): ReactElement {
  const [values, setValues] = useState<Record<string, string | boolean>>(() => ({ ...panel.status.values }));
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const configuredSecretSet = new Set(panel.status.configuredSecrets);

  const handleSave = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setBusyAction("__save__");
    try {
      const res = await api.settings.saveExtensionConfig(panel.extensionId, values);
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
      if (res.ok || res.configurationSaved) {
        // Clear secret inputs after saving so they don't linger in renderer memory
        setValues((prev) => {
          const next = { ...prev };
          for (const f of panel.fields) {
            if (f.type === "secret") delete next[f.key];
          }
          return next;
        });
        await onUpdated();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存扩展配置失败");
    } finally {
      setBusyAction(null);
    }
  };

  const handleAction = async (actionId: string): Promise<void> => {
    const api = getJinnApi();
    if (!api) return;
    setBusyAction(actionId);
    try {
      const res = await api.settings.runExtensionAction(panel.extensionId, actionId, values);
      if (res.configurationSaved) {
        setValues(prev => {
          const next = { ...prev };
          for (const field of panel.fields) if (field.type === "secret") delete next[field.key];
          return next;
        });
      }
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
      // A failed action may still have saved the form. Refresh persisted key status in either case.
      await onUpdated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "执行扩展操作失败");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="mt-3 space-y-3 rounded-lg border border-border bg-surface-recessed p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold">{panel.title}</div>
          <div className="text-[11px] text-muted-foreground">{panel.description}</div>
        </div>
        {panel.status.summary && (
          <Badge variant={panel.status.connected ? "success" : "neutral"}>{panel.status.summary}</Badge>
        )}
      </div>

      {panel.fields.length > 0 && (() => {
        const visibleFields = panel.fields.filter((field) => {
          if (!field.visibleWhen) return true;
          return values[field.visibleWhen.fieldKey] === field.visibleWhen.equals;
        });
        const sections = Array.from(
          visibleFields.reduce((acc, field) => {
            const key = field.section ?? "";
            const list = acc.get(key) ?? [];
            list.push(field);
            acc.set(key, list);
            return acc;
          }, new Map<string, typeof visibleFields>()),
        );
        return (
          <div className="space-y-3">
            {sections.map(([sectionTitle, sectionFields]) => (
              <div key={sectionTitle || "__default"} className="space-y-2">
                {sectionTitle && (
                  <div className="text-[11px] font-medium text-foreground/80">{sectionTitle}</div>
                )}
                <div className="grid gap-2.5 md:grid-cols-2">
                  {sectionFields.map((field) => {
                    const rawVal = values[field.key];
                    const isSecretConfigured = field.type === "secret" && configuredSecretSet.has(field.key);
                    const selectOptions = panel.status.dynamicOptions?.[field.key] ?? field.options ?? [];
                    // One label around the whole field, so its control is named for assistive technology.
                    return (
                      <label key={field.key} className="block space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] text-muted-foreground">
                            {field.label}
                            {field.required ? " *" : ""}
                          </span>
                          {field.type === "secret" && !isSecretConfigured && (
                            <span className="text-[10px] text-muted-foreground">{panel.status.secretStatusUnavailable ? "凭据状态不可读取" : "未检测到单独保存的凭据"}</span>
                          )}
                          {isSecretConfigured && (
                            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-500">
                              <KeyRound className="size-2.5" />
                              已存钥匙串
                            </span>
                          )}
                        </div>

                        {field.type === "secret" ? (
                          <PasswordInput
                            value={typeof rawVal === "string" ? rawVal : ""}
                            onChange={(next) => setValues((prev) => ({ ...prev, [field.key]: next }))}
                            placeholder={isSecretConfigured ? "留空则继续使用钥匙串中已存凭据" : field.placeholder}
                          />
                        ) : field.type === "boolean" ? (
                          <div className="flex h-8 items-center">
                            <Switch
                              checked={Boolean(rawVal)}
                              onCheckedChange={(checked) => setValues((prev) => ({ ...prev, [field.key]: checked }))}
                            />
                          </div>
                        ) : field.type === "select" ? (
                          <Select
                            value={typeof rawVal === "string" ? rawVal : ""}
                            onValueChange={(v) => setValues((prev) => ({ ...prev, [field.key]: v }))}
                          >
                            <SelectTrigger size="sm" className="w-full">
                              <SelectValue placeholder={field.placeholder ?? "请选择"} />
                            </SelectTrigger>
                            <SelectContent>
                              {selectOptions.map((opt) => (
                                <SelectItem key={opt.value} value={opt.value}>
                                  {opt.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Input
                            size="sm"
                            value={typeof rawVal === "string" ? rawVal : ""}
                            onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                            placeholder={field.placeholder}
                          />
                        )}
                        {field.description && <div className="text-[10px] text-muted-foreground">{field.description}</div>}
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        );
      })()}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {panel.fields.length > 0 && (
          <Button
            size="xs"
            variant="secondary"
            disabled={busyAction !== null}
            onClick={() => void handleSave()}
          >
            {busyAction === "__save__" ? <Loader2 className="size-3 animate-spin" /> : <Save className="size-3" />}
            保存配置
          </Button>
        )}
        {panel.actions.map((action) => (
          <Button
            key={action.id}
            size="xs"
            variant={action.variant ?? "secondary"}
            disabled={busyAction !== null}
            onClick={() => void handleAction(action.id)}
          >
            {busyAction === action.id && <Loader2 className="size-3 animate-spin" />}
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  );
}
