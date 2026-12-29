/**
 * Pi 的思考档位全集（与 pi-ai 的 `MODEL_THINKING_LEVELS` 一致）与中文标签——主进程校验入参、
 * 渲染层画选择器，共用这一份。一个模型实际支持哪些档位由它自己的清单给出（`ModelSummary.thinkingLevels`），
 * 未声明思考能力的模型不出选择器。
 */

export const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevelValue = (typeof THINKING_LEVEL_VALUES)[number];

export const THINKING_LEVEL_LABELS: Readonly<Record<ThinkingLevelValue, string>> = {
  off: "关闭",
  minimal: "极简",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};
