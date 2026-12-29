import type { ChatToolStep } from "@shared/chatStream";

const WORKSPACE_DENIAL_PATTERNS: readonly RegExp[] = [
  /授权工作目录之外/u,
  /不在当前对话授权工作目录/u,
  /尚未绑定本地工作目录/u,
  /实际文件写入授权范围.*未获授权/u,
];

const PROTECTED_DENIAL_PATTERNS: readonly RegExp[] = [
  /受保护的系统目录或配置文件/u,
  /敏感凭据/u,
  /凭据隔离范围/u,
  /宿主持久化配置/u,
  /钥匙串|Keychain|受保护目录|其他程序/u,
];

/**
 * Returns true when at least one failed step in a message was blocked solely because the target
 * directory is outside the actual file authorization (not a generic sandbox or credential error).
 */
export function hasWorkspacePermissionDenial(steps: readonly ChatToolStep[] | undefined): boolean {
  if (!steps || steps.length === 0) return false;
  return steps.some((step) => {
    if (step.status !== "error") return false;
    const text = `${step.summary}\n${step.outputPreview ?? ""}`;
    if (PROTECTED_DENIAL_PATTERNS.some((pattern) => pattern.test(text))) return false;
    return WORKSPACE_DENIAL_PATTERNS.some((pattern) => pattern.test(text));
  });
}
