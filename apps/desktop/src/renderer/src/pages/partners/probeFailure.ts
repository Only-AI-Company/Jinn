export interface ProbeFailurePresentation {
  readonly title: string;
  readonly summary: string;
  readonly command: "login" | "install" | null;
}

/** Convert noisy third-party stderr into a useful, security-aware explanation. */
export function describeProbeFailure(raw: string): ProbeFailurePresentation {
  // A CLI may mention keyring loading before failing for an unrelated reason. Only
  // classify a keychain denial when the diagnostic names that access failure directly.
  const keychainBlocked = /(?:keychain|钥匙串).{0,80}(?:denied|blocked|not authorized|拒绝|受限)|errSecInteractionNotAllowed/i.test(raw);
  if (keychainBlocked) {
    return {
      title: "凭证访问受沙箱限制",
      summary: "诊断显示代理尝试调用 macOS 钥匙串工具，但伙伴进程没有钥匙串访问权限；同时代理未能取得有效登录令牌。为避免外部 Agent 读取其他应用的钥匙串凭证，Jinn 不会自动放开整套系统钥匙串。重复点击重试或单纯重新登录不能解决这个权限边界。需要采用独立凭证文件或受限凭证代理接入。",
      command: null,
    };
  }
  if (/\[auth_method_unavailable\]/i.test(raw)) {
    return {
      title: "需要先完成代理登录",
      summary: "代理公布的 ACP 认证方式无法由 Jinn 安全地自动选择或执行。Jinn 不会猜测多个登录选项，也不会把 terminal 认证错误地发送给 authenticate。请按诊断提示，使用该 Agent 自身支持的登录方式完成认证，再重新连接检测。现有伙伴配置未受影响。",
      command: "login",
    };
  }
  if (/\[auth_required\]|auth_required/i.test(raw)) {
    return {
      title: "代理尚未认证",
      summary: "代理公布了唯一可由 ACP authenticate 执行的登录方式，Jinn 已按协议发起认证，但代理没有确认登录完成。请完成刚刚打开的授权流程；如果授权未能启动或仍失败，再运行下方命令完成该 Agent 自己的 CLI 登录。现有伙伴配置未受影响。",
      command: "login",
    };
  }
  if (/\[missing_binary\]|command not found|未在本机找到 ACP 命令/i.test(raw)) {
    return {
      title: "未找到代理命令",
      summary: "本机未找到配置的 ACP 启动命令，请安装该 Agent 或重新选择已安装的命令。",
      command: "install",
    };
  }
  return {
    title: "代理连接失败",
    summary: "代理连接或会话初始化失败。可查看原始诊断定位具体原因。",
    command: null,
  };
}
