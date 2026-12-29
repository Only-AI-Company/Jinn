import { createBashToolDefinition, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DENIAL_PHRASE, explainSandboxDenial, type SandboxDenialContext } from "../safety/sandboxDenial";
import { isMacOsSandboxAvailable, wrapCommandInSeatbelt } from "../safety/seatbeltSandbox";
import { SANDBOX_UNAVAILABLE_REASON } from "../safety/processSandbox";

/**
 * The session's shell tool: Pi's bash, sandboxed to authorized directories and system temporary paths.
 * Direct conversations without a project use host-created temporary execution space.
 */
export function createShellTool(
  cwd: string,
  authorizedWorkspaces: readonly string[],
  fullGrantStillValid?: () => boolean,
  readOnlyRoots: readonly string[] = [],
  extraUnreadable: readonly string[] = [],
): ToolDefinition {
  if (!fullGrantStillValid) return createSandboxedBashTool(cwd, authorizedWorkspaces, readOnlyRoots, extraUnreadable);
  // Only the trusted interactive owner session can receive this host-created grant callback.
  const bash = createBashToolDefinition(cwd, {
    spawnHook: (ctx) => {
      if (!fullGrantStillValid()) throw new Error("完全访问授权已撤销；请在下一轮使用新的权限模式。");
      return ctx;
    },
  });
  return defineTool({
    ...bash,
    description: `${bash.description} 当前可信主 Agent 已获完全访问授权；命令使用当前系统用户权限，仍受操作系统权限及服务认证约束。不得主动读取或披露凭据原文；优先使用已授权 CLI 或受管服务。`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (!fullGrantStillValid()) throw new Error("完全访问授权已撤销；请在下一轮使用新的权限模式。");
      return bash.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

/**
 * Pi's built-in bash tool, wrapped twice:
 *   1. the command runs inside the Seatbelt profile generated from `pathPolicy.ts`;
 *   2. a failed command that was refused by the kernel comes back with a three-part reason instead
 *      of a bare "Operation not permitted", so the model changes approach instead of retrying.
 *
 * The definition is spread, not re-declared: it keeps Pi's execution mode and everything else the tool
 * carries, which a field-by-field copy would silently drop. What Pi would put in the system prompt for
 * bash (`promptSnippet` / `promptGuidelines`) is not shown: the prompt is the host's (`bossPrompt.ts`),
 * which says the one thing that mattered there, that file search goes through bash.
 */
export function createSandboxedBashTool(
  cwd: string,
  authorizedWorkspaces: readonly string[],
  readOnlyRoots: readonly string[] = [],
  extraUnreadable: readonly string[] = [],
): ToolDefinition {
  const isScratchOnly = authorizedWorkspaces.length === 0;
  // Keep Seatbelt's exact `authorizedWorkspaces` unchanged (never widening kernel write grants),
  // while preserving scratch `cwd` in diagnostic context so refusals inside `cwd` are not
  // misreported as "outside authorized workspaces".
  const denialContext: SandboxDenialContext = {
    cwd,
    workspaces: isScratchOnly && cwd ? [cwd] : authorizedWorkspaces,
    scratchOnly: isScratchOnly,
  };
  // The same rule as every other local process: inside the sandbox or not at all.
  if (!isMacOsSandboxAvailable()) {
    return defineTool({
      name: "bash",
      label: "运行命令",
      description: "运行一条命令。这台电脑上没有可用的系统沙箱，所以命令不会执行。",
      parameters: Type.Object({ command: Type.String({ description: "The command to run" }) }),
      async execute() {
        return { content: [{ type: "text" as const, text: SANDBOX_UNAVAILABLE_REASON }], isError: true, details: { ok: false } };
      },
    });
  }
  const bash = createBashToolDefinition(cwd, {
    spawnHook: (ctx) => {
      return { ...ctx, command: wrapCommandInSeatbelt(ctx.command, authorizedWorkspaces, readOnlyRoots, extraUnreadable) };
    },
  });

  // `defineTool` keeps the precise parameter type here and makes the result assignable to Pi's
  // generic `customTools` list (render callbacks are contravariant, so a plain spread is not).
  return defineTool({
    ...bash,
    description: `${bash.description} 命令用 bash 执行，在系统沙箱里跑，工作目录是 ${cwd}；可读取未受保护的普通文件；写入受实际文件授权约束，工作目录不是额外权限边界。`,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      let result: Awaited<ReturnType<typeof bash.execute>>;
      try {
        result = await bash.execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (error) {
        // A refusal can also surface as an error thrown by the tool itself.
        const message = error instanceof Error ? error.message : String(error);
        throw DENIAL_PHRASE.test(message) ? new Error(`${message}\n${explainSandboxDenial(message, denialContext)}`) : error;
      }
      if (!result.isError) return result;
      const output = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      const hint = explainSandboxDenial(output, denialContext);
      return hint ? { ...result, content: [...result.content, { type: "text", text: `\n${hint}` }] } : result;
    },
  });
}
