import type { SkillEntryView } from "@shared/skills";
import { formatExtensionNameString } from "@/lib/labels";

/** The discovered skill as the host lists it; Pi's native facts are optional for older fixtures. */
export type SkillEntry = SkillEntryView;

export interface GlobalSkillsSetting {
  readonly enabled: boolean;
  readonly available: number;
}

export const DEFAULT_SKILL_TEMPLATE = `# 适用场景

当需要处理某类重复工作时，按以下步骤执行：

1. 明确目标与核对条件
2. 优先使用已有工具完成操作并保留证据
3. 结论先行汇报结果
`;

export function formatSkillSource(source: string): string {
  if (!source.includes("/")) return formatExtensionNameString(source);
  const match = source.match(/pi-ext-[a-z0-9-]+/i);
  if (match) return formatExtensionNameString(match[0]);
  if (source.includes("/.jinn/skills")) return "本地技能";
  const tail = source.split("/").pop();
  return tail ? formatExtensionNameString(tail) : "本地技能";
}
