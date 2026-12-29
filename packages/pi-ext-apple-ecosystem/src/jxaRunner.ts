import { execFile } from "node:child_process";

/**
 * One JXA program and the data it works on. The program never contains the data: the payload is
 * serialized to JSON and handed over as `argv[0]`, so a title or calendar name cannot turn into
 * script. Tests substitute an in-memory executor instead of launching osascript.
 */
export interface JxaExecutor {
  run(script: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
}

export type AppleEcosystemErrorCode =
  | "tcc_denied"
  | "missing_container"
  | "platform_unsupported"
  | "timeout"
  | "cancelled"
  | "unknown";

/** Why a JXA call ended: a platform, a permission or the automation itself. */
export class AppleEcosystemError extends Error {
  readonly code: AppleEcosystemErrorCode;

  constructor(message: string, code: AppleEcosystemErrorCode = "unknown") {
    super(message);
    this.name = "AppleEcosystemError";
    this.code = code;
  }
}

const JXA_TIMEOUT_MS = 15_000;
const JXA_MAX_BUFFER = 8 * 1024 * 1024;
const STRICT_ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;

const TCC_PATTERN = /-1743\b|not authorized|未授权|未获授权|不允许发送 apple 事件/i;
const MISSING_TARGET_PATTERN = /-1728\b|can't get object|找不到对象/i;

const TCC_MESSAGE =
  "macOS 拒绝了对「日历」或「提醒事项」的自动化访问。请打开 系统设置 → 隐私与安全性 → 自动化，允许 Jinn 控制「日历」和「提醒事项」，然后重试。";

const MISSING_TARGET_MESSAGE =
  "macOS 里找不到目标日历或提醒清单。请先在「日历」/「提醒事项」中创建同名日历或清单，或在插件设置里改成已经存在的名称。";

/** Classifies raw osascript error output into a structured code + human-readable actionable text. */
export function classifyOsascriptFailure(raw: string): {
  readonly code: AppleEcosystemErrorCode;
  readonly message: string;
} {
  const text = raw.trim();
  if (TCC_PATTERN.test(text)) return { code: "tcc_denied", message: TCC_MESSAGE };
  if (MISSING_TARGET_PATTERN.test(text)) return { code: "missing_container", message: MISSING_TARGET_MESSAGE };
  // Strip raw command-line echo (`Command failed: osascript -l JavaScript -e ...`) that leaks JXA source.
  const sanitized = text.replace(/Command failed:\s*osascript[\s\S]*$/iu, "").trim();
  return {
    code: "unknown",
    message: `读取 Apple 日历/提醒事项失败：${sanitized || "osascript 执行失败或超时"}`,
  };
}

/** Turns a raw osascript failure into something a person can act on, without leaking raw JXA source. */
export function translateOsascriptFailure(raw: string): string {
  return classifyOsascriptFailure(raw).message;
}

/** True when an error represents a macOS TCC Automation refusal (`-1743` / not authorized). */
export function isTccPermissionError(error: unknown): boolean {
  if (error instanceof AppleEcosystemError) {
    return error.code === "tcc_denied" || TCC_PATTERN.test(error.message) || error.message === TCC_MESSAGE;
  }
  if (error instanceof Error) {
    return TCC_PATTERN.test(error.message) || error.message.includes("隐私与安全性 → 自动化");
  }
  return false;
}

export function assertMacPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin") {
    throw new AppleEcosystemError(
      "Apple 日历与提醒事项只在 macOS 上可用；当前系统不是 macOS，无法读写这些数据。",
      "platform_unsupported",
    );
  }
}

function parseOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppleEcosystemError("osascript 返回了无法解析的结果，本次操作的结果未知；请先在日历/提醒事项里确认，再决定是否重试。");
  }
}

/** The real executor: fixed argv, JSON payload, bounded time, AbortSignal-aware — no shell, no string-built script. */
export function createOsascriptExecutor(
  options: { readonly platform?: NodeJS.Platform; readonly timeoutMs?: number } = {},
): JxaExecutor {
  const platform = options.platform ?? process.platform;
  const timeout = options.timeoutMs ?? JXA_TIMEOUT_MS;
  return {
    run(script, payload, signal) {
      return new Promise<unknown>((resolve, reject) => {
        try {
          assertMacPlatform(platform);
        } catch (platformError) {
          reject(platformError);
          return;
        }
        if (signal?.aborted) {
          reject(new AppleEcosystemError("读取 Apple 日历/提醒事项已取消。", "cancelled"));
          return;
        }
        execFile(
          "osascript",
          ["-l", "JavaScript", "-e", script, "--", JSON.stringify(payload)],
          { timeout, maxBuffer: JXA_MAX_BUFFER, signal },
          (error, stdout, stderr) => {
            if (error) {
              if (signal?.aborted || (error as { code?: string }).code === "ABORT_ERR") {
                reject(new AppleEcosystemError("读取 Apple 日历/提醒事项已取消。", "cancelled"));
                return;
              }
              if (error.killed) {
                reject(
                  new AppleEcosystemError(
                    `读取 Apple 日历/提醒事项超时（超过 ${Math.round(timeout / 1000)} 秒），请缩小查询范围或指定单个日历/清单后重试。`,
                    "timeout",
                  ),
                );
                return;
              }
              const classified = classifyOsascriptFailure(stderr || error.message);
              reject(new AppleEcosystemError(classified.message, classified.code));
              return;
            }
            try {
              resolve(parseOutput(stdout));
            } catch (parseError) {
              reject(parseError);
            }
          },
        );
      });
    },
  };
}

/** A strict ISO-8601 timestamp, or an actionable error naming what was wrong. */
export function requireIsoDate(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || !STRICT_ISO_DATE_RE.test(trimmed) || Number.isNaN(new Date(trimmed).getTime())) {
    throw new AppleEcosystemError(`${label}不是有效的 ISO 8601 时间，请使用如 2026-12-11T09:00:00+08:00 或 2026-12-11T09:00:00Z 的格式。`);
  }
  return trimmed;
}
