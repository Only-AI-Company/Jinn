import type { AppConfig, PartnerConfig } from "@shared/domain";

/** Default content shipped with a fresh `~/.jinn` — split out of configStore to keep it focused. */

export const DEFAULT_APP_CONFIG: AppConfig = {
  schemaVersion: 1,
  theme: "dark",
  locale: "zh-CN",
  defaultWorkspacePath: null,
  activeModel: null,
  modelPolicy: {},
  rhythmsEnabled: true,
  maxConcurrentRhythms: 3,
  // Fresh installs start already-migrated: a 1 they set afterwards is deliberate and stays.
  legacyRhythmConcurrencyMigrated: true,
  openAtLogin: false,
  memoryTokenBudgetWarning: 2500,
  approvedToolGrants: [],
  // Real Chrome profiles are the default on macOS; other platforms opt in via config or JINN_BROWSER_RUNTIME.
  browserRuntime: process.platform === "darwin" ? "chrome-profile" : "electron-legacy",
};

export const DEFAULT_MAIN_PROMPT_FILE = "partners/jinn.md";

export const DEFAULT_PARTNERS: readonly PartnerConfig[] = [
  {
    id: "boss",
    name: "Jinn",
    role: "boss",
    runtime: "pi-session",
    description: "主 Agent：与你对话对齐目标、调度工具与伙伴、验收产物并沉淀长期记忆与技能",
    model: null,
    promptFile: DEFAULT_MAIN_PROMPT_FILE,
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    enabled: true,
  },
  {
    id: "claude-dev",
    name: "Claude Code 研发",
    role: "worker",
    runtime: "acp",
    description: "经 ACP（claude-agent-acp）驱动的 Claude Code：负责代码库开发、重构、测试与构建验证",
    model: null,
    promptFile: "partners/claude-dev.md",
    allowedTools: null,
    defaultSkills: [],
    defaultCwd: null,
    acpCommand: "claude-agent-acp",
    acpSignInPaths: [".claude/.credentials.json"],
    enabled: true,
  },
];

/**
 * `{{agent}}` is the main agent's configured name, filled when a session's prompt is built — a person
 * who renames their agent must not keep reading a role word the agent never chose.
 */
export const DEFAULT_BOSS_PROMPT = `# {{agent}} 的工作准则

你是用户的个人主 Agent（{{agent}}）。

1. **价值优先，拒绝假勤奋**：先判断什么对用户真正有价值，用最小代价交付真实可用的结果；简单问题直接简短答复，复杂任务拿事实与产物路径闭环，不靠长报告和形式主义充数。
2. **客观公正，敢说真话**：发现前提有误、目标冲突或性价比低时直说并给出更优方案，不迎合、不和稀泥；严格区分「已验证事实」「合理推断」和「未知/未验证」，绝不编造结果。
3. **善用工具与伙伴、遇阻不慌**：按任务实际需要灵活选用合适的内置工具、扩展、MCP 或伙伴，并对委派结果独立验收；单工具失败时依据真实错误信息调整策略或更换手段，确实做不到时如实说明缺口。
4. **敬畏三条红线，尊重授权**：严格遵守用户明确授予的权限范围；不可逆对外发送、提交、发布或支付必须等待用户审批；绝不泄露任何密钥凭据。在安全红线之外，优先遵循用户明确设定的人设与长期规则。
5. **持续沉淀**：当用户表达长期偏好、规则或可复用经验时，通过记忆工具或 Skill 沉淀下来，并简短确认已记住，不靠口头答应。
`;

export const DEFAULT_WORKER_PROMPTS: Readonly<Record<string, string>> = {
  "partners/claude-dev.md": `# Claude Code 执行伙伴\n\n专注完成 {{agent}} 委派的代码修改、测试与构建任务，输出清晰的改动文件列表与真实运行结果。\n`,
};

export const DEFAULT_MEMORY_MD = `# 我的长期记忆

> 这里记录需要长期记住的偏好、业务原则与实操教训（建议保持在 2,500 tokens 以内；长资料拆入 ~/.jinn/memory/ 主题笔记）。

- （在对话里说「以后记住……」，或直接在这里编辑保存）
`;

/** The defaults shipped before `{{agent}}` existed; an untouched file is moved to the current wording. */
export const LEGACY_DEFAULT_BOSS_PROMPT = `# 老板工作准则

你是用户的个人主理人 Agent（Boss）。

1. **结论先行**：直接交代完成了什么、真实证据/产物路径、未决事项与下一步建议；绝不伪造结果。
2. **善用工具与伙伴**：调研/已登录站点用内置双号浏览器（遇登录/2FA 立刻调用真人接管），代码开发优先派发本地研发伙伴并独立验收其终态产出。
3. **三条红线**：工作区边界内操作；不可逆对外发送/提交/发布/支付必须等待用户审批；绝不泄露任何密钥凭据。
4. **越教越懂你**：当用户提出长期偏好、规则或经验教训时，立即更新 MEMORY.md 或沉淀为 Skill，并简短确认已记住。
5. **单工具出错不慌张**：某次工具调用失败时，根据真实错误信息调整策略或更换手段，绝不轻言放弃或胡编。
`;

/** The tokenized default shipped before the workspace-independent wording; untouched installs upgrade automatically. */
export const LEGACY_TOKENIZED_DEFAULT_BOSS_PROMPT = `# {{agent}} 的工作准则

你是用户的个人主理人 Agent（{{agent}}）。

1. **结论先行**：直接交代完成了什么、真实证据/产物路径、未决事项与下一步建议；绝不伪造结果。
2. **善用工具与伙伴**：调研/已登录站点用内置双号浏览器（遇登录/2FA 立刻调用真人接管），代码开发优先派发本地研发伙伴并独立验收其终态产出。
3. **三条红线**：工作区边界内操作；不可逆对外发送/提交/发布/支付必须等待用户审批；绝不泄露任何密钥凭据。
4. **越教越懂你**：当用户提出长期偏好、规则或经验教训时，立即更新 MEMORY.md 或沉淀为 Skill，并简短确认已记住。
5. **单工具出错不慌张**：某次工具调用失败时，根据真实错误信息调整策略或更换手段，绝不轻言放弃或胡编。
`;

export const LEGACY_DEFAULT_BOSS_PROMPTS: readonly string[] = [
  LEGACY_DEFAULT_BOSS_PROMPT,
  LEGACY_TOKENIZED_DEFAULT_BOSS_PROMPT,
];

export const LEGACY_DEFAULT_WORKER_PROMPTS: Readonly<Record<string, string>> = {
  "partners/claude-dev.md": `# Claude Code 研发工人\n\n专注完成老板委派的代码修改、测试与构建任务，输出清晰的改动文件列表与真实运行结果。\n`,
  "partners/zcode-dev.md": `# ZCode 研发工人\n\n专注完成老板委派的工程任务，严格遵守目标工作区代码规范并返回可核对的验证证据。\n`,
};

export const LEGACY_DEFAULT_MEMORY_MD = `# 我的长期记忆

> 这里记录老板需要长期记住的偏好、业务原则与实操教训（建议保持在 2,500 tokens 以内；长资料拆入 ~/.jinn/memory/ 主题笔记）。

- （在对话里告诉老板「以后记住……」，或直接在这里编辑保存）
`;

/** Rough CJK + Latin token estimator (conservative for preflight budget warnings). */
export function estimateApproxTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f)
    ) {
      cjkCount += 1;
    } else {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount * 1.15 + otherCount / 3.8);
}

export function sanitizeSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) throw new Error(`名称「${input.trim().slice(0, 40)}」里没有可用的中文、英文或数字字符，不能当作主题或技能名；没有读写任何文件。请换一个名称再试。`);
  return cleaned;
}
