import { Plus, X } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ModelPolicyConfig, ModelSelection, ModelTier, ModelTierPolicy } from "@shared/domain";
import type { ModelSummary } from "@shared/ipc";
// The app's picker with each provider's logo in front of its models (optional: no icon, no mark).
import { ProviderIconModelSelectPill as ModelSelectPill } from "@/components/domains/provider-icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

interface ModelPolicySectionProps {
  readonly config: ModelPolicyConfig | null;
  readonly models: readonly ModelSummary[];
  readonly onSave: (policy: ModelPolicyConfig) => Promise<void>;
}

interface TierMeta {
  readonly tier: ModelTier;
  readonly title: string;
  readonly hint: string;
}

const TIER_META: readonly TierMeta[] = [
  {
    tier: "fast",
    title: "极速档",
    hint: "显式指定了极速档模型的任务才走此档（2026-12-19 起触发来源不再自动降档）。",
  },
  {
    tier: "reasoning",
    title: "推理档",
    hint: "商业策略分析、长文调研综合与常规用户对话。",
  },
  {
    tier: "critical",
    title: "拍板档",
    hint: "高价值商业决策与关键拍板；额度耗尽或无达标模型时挂起，不静默降级。",
  },
  {
    tier: "vision",
    title: "视觉档",
    hint: "带图片附件或页面截图识别的回合自动路由到这一档。",
  },
];

function modelKey(selection: ModelSelection): string {
  return `${selection.provider}/${selection.modelId}`;
}

/** A tier object without unset optional fields, so the saved JSON stays clean. */
function tierPolicyValue(
  primary: ModelSelection,
  current: ModelTierPolicy | undefined,
): ModelTierPolicy {
  return {
    primary,
    ...(current?.fallback?.length ? { fallback: [...current.fallback] } : {}),
    ...(current?.allowQualityDowngrade !== undefined
      ? { allowQualityDowngrade: current.allowQualityDowngrade }
      : {}),
  };
}

function withTier(
  policy: ModelPolicyConfig,
  tier: ModelTier,
  value: ModelTierPolicy | undefined,
): ModelPolicyConfig {
  switch (tier) {
    case "fast":
      return { ...policy, fast: value };
    case "reasoning":
      return { ...policy, reasoning: value };
    case "critical":
      return { ...policy, critical: value };
    case "vision":
      return { ...policy, vision: value };
  }
}

/**
 * 「设置 → 模型服务 → 主脑分档」：四个档位各自的主模型与备用链，critical 档的禁止降级开关。
 * 未配置的档位保持现有模型选择优先级（伙伴模型 → 全局默认模型 → 首个可用模型）。
 */
export function ModelPolicySection({ config, models, onSave }: ModelPolicySectionProps): ReactElement {
  const [policy, setPolicy] = useState<ModelPolicyConfig>(() => config ?? {});

  useEffect(() => {
    setPolicy(config ?? {});
  }, [config]);

  const persist = async (next: ModelPolicyConfig): Promise<void> => {
    const previous = policy;
    setPolicy(next);
    try {
      await onSave(next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存分档配置失败，原配置未受影响");
      setPolicy(previous);
    }
  };

  const setTierPrimary = (tier: ModelTier, selection: ModelSelection): void => {
    void persist(withTier(policy, tier, tierPolicyValue(selection, policy[tier])));
  };

  const clearTier = (tier: ModelTier): void => {
    void persist(withTier(policy, tier, undefined));
  };

  const addFallback = (tier: ModelTier, selection: ModelSelection): void => {
    const current = policy[tier];
    if (!current) return;
    if (modelKey(current.primary) === modelKey(selection)) return;
    const existing = current.fallback ?? [];
    if (existing.some((item) => modelKey(item) === modelKey(selection))) return;
    void persist(withTier(policy, tier, { ...current, fallback: [...existing, selection] }));
  };

  const removeFallback = (tier: ModelTier, index: number): void => {
    const current = policy[tier];
    if (!current?.fallback) return;
    const next = current.fallback.filter((_, i) => i !== index);
    void persist(withTier(policy, tier, { ...current, ...(next.length > 0 ? { fallback: next } : {}) }));
  };

  const setCriticalDowngradeForbidden = (forbidden: boolean): void => {
    const current = policy.critical;
    if (!current) return;
    void persist(withTier(policy, "critical", { ...current, allowQualityDowngrade: !forbidden }));
  };

  return (
    <details className="space-y-3 rounded-2xl bg-surface-recessed/70 p-4" data-testid="model-policy-section">
      <summary className="cursor-pointer text-[13px] font-semibold tracking-tight">高级模型策略（可选）</summary>
      <div className="space-y-0.5">
        <p className="text-[11px] text-muted-foreground">
          保留已有按场景选择及备用切换配置，不需要逐一设置。当前路由依据触发来源、显式选择和图片输入，并非自动判断任务重要性。
        </p>
      </div>

      <div className="grid gap-3 xl:grid-cols-2">
        {TIER_META.map((meta) => {
          const tierPolicy = policy[meta.tier];
          return (
            <div key={meta.tier} className="space-y-2.5 rounded-xl bg-background/85 p-3.5" data-tier={meta.tier}>
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2 text-[13px] font-semibold">
                    {meta.title}
                    <Badge variant="neutral">{meta.tier}</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">{meta.hint}</p>
                </div>
                {tierPolicy && (
                  <Button size="sm" variant="ghost" onClick={() => clearTier(meta.tier)}>
                    清除
                  </Button>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                <span className="w-16 shrink-0 text-xs text-muted-foreground">主模型</span>
                <ModelSelectPill
                  models={models}
                  value={tierPolicy?.primary ?? null}
                  onChange={(selection) => setTierPrimary(meta.tier, selection)}
                  placeholder="未配置（回退默认模型）"
                />
              </div>

              {(tierPolicy?.fallback ?? []).map((selection, index) => (
                <div key={`${modelKey(selection)}-${index}`} className="flex items-center justify-between gap-2">
                  <span className="w-16 shrink-0 text-xs text-muted-foreground">备用 {index + 1}</span>
                  <ModelSelectPill
                    models={models}
                    value={selection}
                    onChange={(next) => {
                      const current = policy[meta.tier];
                      if (!current?.fallback) return;
                      const nextList = current.fallback.map((item, i) => (i === index ? next : item));
                      void persist(withTier(policy, meta.tier, { ...current, fallback: nextList }));
                    }}
                  />
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`移除备用模型 ${modelKey(selection)}`}
                    onClick={() => removeFallback(meta.tier, index)}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ))}

              {tierPolicy && (
                <div className="flex items-center justify-between gap-2">
                  <span className="w-16 shrink-0 text-xs text-muted-foreground">追加备用</span>
                  <ModelSelectPill
                    models={models}
                    value={null}
                    onChange={(selection) => addFallback(meta.tier, selection)}
                    placeholder="添加备用模型"
                  />
                </div>
              )}

              {meta.tier === "critical" && tierPolicy && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border p-2.5">
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium">禁止降级</div>
                    <p className="text-[11px] text-muted-foreground">
                      开启后额度耗尽或无达标模型时挂起报错并保留输入，绝不静默切换到弱模型。
                    </p>
                  </div>
                  <Switch
                    checked={tierPolicy.allowQualityDowngrade !== true}
                    onCheckedChange={(checked) => setCriticalDowngradeForbidden(checked)}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Plus className="size-3" aria-hidden />
        备用链按顺序接管：同一档位内主模型限流或断流时，先切第一备用，再切第二备用（单轮最多两次）。
      </div>
    </details>
  );
}
