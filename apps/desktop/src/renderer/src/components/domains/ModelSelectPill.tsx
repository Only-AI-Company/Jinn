import { SlidersHorizontal } from "lucide-react";
import { useMemo, type ReactElement, type ReactNode } from "react";
import type { ModelSelection } from "@shared/domain";
import type { ModelSummary } from "@shared/ipc";
import { formatResourceRef } from "@shared/resourceRefs";
import { ModelPicker, type PickerModel } from "@/components/ui/model-picker";
import { useAppStore } from "@/store/useAppStore";

function formatWindow(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M 上下文`;
  return `${Math.round(tokens / 1000)}K 上下文`;
}

function isSameModel(model: ModelSummary, selection: ModelSelection | null): boolean {
  return Boolean(selection && model.provider === selection.provider && model.modelId === selection.modelId);
}

/**
 * The models the pickers offer: switched on, and their provider switched on too. The one exception
 * is the model in use — switching its provider off never pulls it out from under the conversation,
 * and it goes once the person picks another.
 */
export function offeredModels(
  models: readonly ModelSummary[],
  inUse: ModelSelection | null = null,
): readonly ModelSummary[] {
  const usable = (m: ModelSummary): boolean => m.providerEnabled !== false || isSameModel(m, inUse);
  const enabled = models.filter((m) => m.enabled && usable(m));
  return enabled.length > 0 ? enabled : models.filter((m) => m.hasAuth && usable(m)).slice(0, 60);
}

export function isModelOffered(models: readonly ModelSummary[], selection: ModelSelection | null): boolean {
  return offeredModels(models, selection).some((m) => isSameModel(m, selection));
}

/** What an empty list says: every provider switched off is a different dead end from no model switched on. */
function emptyNotice(models: readonly ModelSummary[]): string {
  return models.length > 0 && models.every((m) => m.providerEnabled === false)
    ? "暂无已启用的供应商"
    : "暂无已启用模型，请在「设置 → 模型服务」勾选";
}

const MANAGE_LABEL = "管理模型与供应商";

export interface ModelSelectPillProps {
  readonly models: readonly ModelSummary[];
  readonly value: ModelSelection | null;
  readonly onChange: (model: ModelSelection) => void;
  readonly onOpenChange?: (open: boolean) => void;
  readonly triggerClassName?: string;
  readonly placeholder?: string;
  /**
   * Something to show in front of a model, in the list and on the trigger (a provider's logo, say).
   * Asked for per model; the pill itself knows nothing about what comes back.
   */
  readonly leading?: (model: ModelSummary) => ReactNode;
}

export function ModelSelectPill({
  models,
  value,
  onChange,
  onOpenChange,
  triggerClassName,
  placeholder = "选择模型",
  leading,
}: ModelSelectPillProps): ReactElement {
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const focusResource = useAppStore((s) => s.focusResource);

  const pickerModels = useMemo<readonly PickerModel[]>(() => {
    const sorted = [...offeredModels(models, value)].sort((a, b) => {
      if (a.isLoopback !== b.isLoopback) return Number(a.isLoopback) - Number(b.isLoopback);
      if (a.hasAuth !== b.hasAuth) return Number(b.hasAuth) - Number(a.hasAuth);
      const provCmp = a.providerName.localeCompare(b.providerName);
      return provCmp !== 0 ? provCmp : a.name.localeCompare(b.name);
    });
    return sorted.map((m) => {
      const modelName = m.name && m.name !== m.modelId ? m.name : m.modelId;
      return {
        id: `${m.provider}/${m.modelId}`,
        name: modelName,
        provider: m.providerName,
        icon: leading?.(m),
        description: [m.providerName, m.modelId, formatWindow(m.contextWindow), m.hasAuth ? "已配密钥" : "未配密钥"]
          .filter(Boolean)
          .join(" · "),
        // Only the model in use can be here with its provider off; the note says why it still is.
        ...(m.providerEnabled === false ? { note: "服务商已停用" } : {}),
      };
    });
  }, [models, value, leading]);

  const selectedKey = value ? `${value.provider}/${value.modelId}` : "";

  return (
    <ModelPicker
      models={pickerModels}
      value={selectedKey}
      onChange={(id) => {
        const sep = id.indexOf("/");
        if (sep > 0) {
          onChange({ provider: id.slice(0, sep), modelId: id.slice(sep + 1) });
        }
      }}
      onOpenChange={onOpenChange}
      placeholder={placeholder}
      searchPlaceholder="搜索已启用模型..."
      emptyText={pickerModels.length === 0 ? emptyNotice(models) : "没有匹配的模型"}
      triggerClassName={triggerClassName}
      footerAction={{
        label: MANAGE_LABEL,
        icon: <SlidersHorizontal className="size-3.5" />,
        onClick: () => {
          // The models page is where this lands whether or not the model in use can still be
          // found; when it can, its provider opens with that model pointed out.
          openSettingsTab("models");
          if (value) {
            void focusResource(
              formatResourceRef({ kind: "model", target: `${value.provider}/${value.modelId}` }),
              "settings",
            );
          }
        },
      }}
    />
  );
}
