import type { PermissionPolicy } from "@shared/domain";
import type { ConfigStore } from "../storage/configStore";
import { loadPermissionPolicy, permissionPolicyFilePath } from "../safety/permissionPolicy";
import { mainAgentName, withAgentName } from "@shared/agentName";
import { citationSectionText } from "@shared/resourceRefs";

/**
 * The base system prompt of a session, by role: the partner's own persona, and what the shell is for
 * it. MEMORY.md and the browser are contributed by their own extensions (`pi-ext-memory`,
 * `pi-ext-browser`) through Pi's native `before_agent_start` hook, so they are deliberately not
 * assembled here.
 *
 * `SessionFactory` builds the prompt from the session's own `partnerId` and working directory. It is
 * never looked up through the thread a session is attributed to: a worker's session is attributed to
 * the boss's thread (for approvals and events) and must still speak with the worker's persona.
 */

/** File search notice aligned with Pi's read-only builtin search tools unlocked alongside bash. */
const FILE_SEARCH_NOTICE = "查找文件、搜索内容优先使用只读内置工具 find、grep、ls，也可按需用 bash。";

function fileSearchNotice(allowed?: (name: string) => boolean): string {
  return !allowed || ["find", "grep", "ls"].every(allowed) ? FILE_SEARCH_NOTICE : "";
}

/** The terminal in the workbench is the user's own; the model's commands run elsewhere and must not pretend otherwise. */
const USER_TERMINAL_NOTICE =
  "右侧工作台里用户手动打开的本机终端完全属于用户个人，你看不到里面的内容也不能向其输入。";

/** What the sandboxed shell can and cannot reach when it runs in the directory the sentence names. */
const SANDBOX_REACH =
  "在系统沙箱里执行命令：可以读取普通文件、在授权范围内写入、使用 git、访问网络；受保护凭据和系统控制面仍受独立规则约束。";

/** Optional trailing action chips so the person can decide in one click instead of typing. */
const QUICK_ACTIONS_SECTION =
  "## 快捷选项\n当你给出 2–4 个明确的下一步供用户拍板时，可在回复最末尾附加一个 ```jinn-actions 代码块（每行一个简短选项，必要时可用「按钮文案 | 完整回复」格式），界面会自动渲染为可点击按钮；不需要拍板时不要加。用户只要草稿、只读分析或禁止执行时省略整个选项块。不得代用户预填批准、授权或确认外发的回复。";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"] as const;

/**
 * What day it is where the person is. A model has no clock: asked to file a handbook in the
 * person's knowledge, one dated it "2026-07" and named the file so, on 2026-12-18.
 *
 * The day only. The system prompt is the head of every request, so anything in it that changes
 * makes the whole conversation uncached at the next turn, and a clock with minutes did that every
 * minute. When a message was sent travels with the message (`rawInputRefs`, the envelope header),
 * and the exact moment is one `date` away.
 */
function nowSection(now: Date): string {
  const two = (value: number): string => String(value).padStart(2, "0");
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `## 时间\n今天是 ${day}（星期${WEEKDAYS[now.getDay()]}）${zone ? `，${zone}` : ""}。写日期、给文件起名、判断「今天」和「最近」都以它为准，不要凭印象猜。需要具体时刻时运行 date；每条消息也带着它的发送时间。`;
}

/**
 * What a run nobody is watching knows up front: its outward steps are kept for the person and not
 * lost. Until 2026-12-26 such a step was only parked and described in a report, and the person had
 * to ask for it again by hand.
 */
const UNATTENDED_SECTION =
  "## 无人值守的运行\n这次运行没有人守着。需要本人批准的对外操作（发信、提交、发布等）直接发起调用：它不会执行，而是作为提案交给本人，批准后在这个对话里自动执行一次，不必只在汇报里描述。做完能自主完成的部分就收尾，最后用几句话说清楚做成了什么、还有什么在等本人。";

export interface BossSystemPromptOptions {
  /** True for interactive user conversations; false for unattended runs such as scheduled rhythms. */
  readonly interactive?: boolean;
  readonly isAllowed?: (name: string) => boolean;
  /** Authorized writable project directories currently in scope for this session (excluding scratch). */
  readonly workspacePaths?: readonly string[];
  /** The moment the prompt is built for; the app passes none and the clock is read, a run passes its own. */
  readonly now?: Date;
}

function formatDirList(dirs: readonly string[]): string {
  return dirs.map((dir) => `\`${dir}\``).join("、");
}

export function buildBossSystemPrompt(
  configStore: ConfigStore,
  partnerId: string,
  workspacePath: string | null,
  scratchPath?: string,
  effectivePolicy?: PermissionPolicy,
  fullLocal = false,
  options?: BossSystemPromptOptions,
): string {
  const interactive = options?.interactive ?? true;
  const partner = configStore.getPartner(partnerId);
  const agentName =
    partner?.role === "worker"
      ? mainAgentName(configStore.listPartners())
      : partner?.name.trim() || mainAgentName(configStore.listPartners());
  const partnerPrompt = partner ? withAgentName(configStore.readPartnerPrompt(partner).trim(), agentName) : "";
  const fullLocalDirHint = workspacePath
    ? `本对话当前绑定本地工作目录：\`${workspacePath}\`（仅提供默认工作目录与上下文）。`
    : scratchPath
      ? `本对话未绑定项目目录，当前默认临时执行目录：\`${scratchPath}\`（仅提供上下文）。`
      : "工作目录只提供上下文。";
  const escalationHint = interactive
    ? "需要更多权限的步骤（例如向私有仓库认证）请交给用户在右侧终端执行。"
    : "需要更多权限的步骤请在结果里说明还差什么、需要用户如何处理。";
  // What the shell is, its state in this thread, and what it can and cannot reach — said once, here.
  const canUseShell = options?.isAllowed?.("bash") !== false;
  const searchNotice = fileSearchNotice(options?.isAllowed);
  const shellNotice = fullLocal
    ? `## 命令行\n当前主 Agent 已明确获完全访问授权。本地 Bash 以当前系统用户权限执行；${fullLocalDirHint}${searchNotice}不读取或披露凭据原文；系统及第三方认证仍有效。`
    : workspacePath
      ? `## 命令行\n本对话已绑定本地工作目录：\`${workspacePath}\`。bash 工具以这个目录为工作目录。${SANDBOX_REACH}${searchNotice}${escalationHint}`
      : scratchPath
        ? `## 命令行\n本对话未绑定项目目录，但拥有独立临时执行目录：\`${scratchPath}\`。可用的 bash、文件工具、浏览器、MCP 等以实际工具列表为准；可以执行计算、网络研究、临时文件处理及非项目任务。${searchNotice}只允许写入临时目录及明确授权的目录；不得把临时目录当成项目授权。需要持久保存的交付物请使用用户已授权的目标位置。仅在所需写入超出当前文件授权时说明缺少的权限；不要把选择 Workspace 当成所有任务的前提。`
        : "## 命令行\n未绑定项目目录。执行能力以实际工具列表为准；非项目任务不需要绑定目录。";

  const scope = (effectivePolicy ?? loadPermissionPolicy(permissionPolicyFilePath(configStore.getPaths().homeDir))).fileWriteAccess;
  const authorizedContextDirs = Array.from(
    new Set(
      (options?.workspacePaths ?? (workspacePath ? [workspacePath] : []))
        .map((dir) => dir.trim())
        .filter((dir) => dir !== "" && dir !== "/" && dir !== scratchPath),
    ),
  );
  const accessNotice = fullLocal
    ? "文件授权：全机普通文件可跨项目访问；完全访问本地命令没有 Jinn 文件沙箱。专用服务与浏览器的独立授权仍有效。"
    : scope?.mode === "full"
      ? "文件授权：用户已选择全机普通文件写入，可跨项目选择路径，不需要绑定 Workspace。凭据与系统保护及外发审批仍然有效。"
      : scope?.mode === "directories"
        ? scope.roots.length > 0
          ? `文件授权：指定目录可写（${formatDirList(scope.roots)}）${scratchPath ? `，以及当前临时执行目录 \`${scratchPath}\`` : ""}。选择 Workspace 只提供上下文，不增加授权。`
          : "文件授权：指定目录模式，当前未配置持久可写目录（仅临时执行目录可写）。选择 Workspace 只提供上下文，不增加授权。"
        : authorizedContextDirs.length > 0
          ? `文件授权：当前会话授权可写目录：${formatDirList(authorizedContextDirs)}；普通文件读取和非项目任务不依赖 Workspace，可在独立权限设置中扩大文件写入范围。`
          : "文件授权：现有项目授权兼容模式（当前仅临时执行目录可写）；普通文件读取和非项目任务不依赖 Workspace，可在独立权限设置中扩大文件写入范围。";
  const parts: string[] = [];
  if (partnerPrompt) parts.push(partnerPrompt);
  // F-04（S3）: persona 为空时模型仍要知道自己是谁——静态默认身份句，进 preamble 缓存前缀。
  else parts.push(`你是 ${agentName}：用户的个人桌面 Agent，管理目标、任务、收件箱、知识库与外部服务接入；用户的最新要求优先。`);
  const environment = canUseShell ? shellNotice
    : `## 执行环境\n${fullLocalDirHint}当前未提供命令行执行能力。可用操作以本次工具定义和能力说明为准。`;
  parts.push(environment, accessNotice, nowSection(options?.now ?? new Date()));
  if (interactive) parts.push(USER_TERMINAL_NOTICE);
  else parts.push(UNATTENDED_SECTION);
  parts.push(citationSectionText());
  if (interactive) parts.push(QUICK_ACTIONS_SECTION);
  return parts.join("\n\n");
}

/** A worker's prompt: its own persona, and the shell it has in the directory the job runs in. */
export function buildWorkerSystemPrompt(configStore: ConfigStore, partnerId: string, cwd: string, allowed?: (name: string) => boolean): string {
  const searchNotice = fileSearchNotice(allowed);
  const partner = configStore.getPartner(partnerId);
  const agentName = mainAgentName(configStore.listPartners());
  const partnerPrompt = partner ? withAgentName(configStore.readPartnerPrompt(partner).trim(), agentName) : "";
  const parts: string[] = [];
  if (partnerPrompt) parts.push(partnerPrompt);
  parts.push(
    allowed?.("bash") === false
      ? `## 执行环境\n工作目录为 \`${cwd}\`。当前未提供命令行执行能力。`
      : `## 命令行\nbash 工具以 \`${cwd}\` 为工作目录。${SANDBOX_REACH}${searchNotice}做不了的步骤在结果里说明还差什么、需要谁来处理，不要绕过限制。`,
  );
  return parts.join("\n\n");
}
