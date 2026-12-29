import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";

/** Registers an `ipcMain.handle` channel whose handler takes any arguments. */
export type TrustedIpcHandle = (
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: never[]) => unknown,
) => void;

const REFUSAL = "Jinn 的内部接口只对应用自己的窗口开放。";

/**
 * Acceptance fault injection: JINN_TEST_FAIL_IPC is a comma list of `channel:count` entries
 * (count omitted = 1). The named channel rejects that many times with a real IPC error, then
 * succeeds, so a real Electron scenario can prove a failed read is shown, kept apart from empty,
 * and recovers on retry. Unset in normal runs; never reads arguments or data.
 *
 * JINN_TEST_DELAY_IPC is the same comma list shape with `channel:ms` entries: the named channels
 * answer AFTER the given delay, so a real scenario can hold one read in flight while another
 * starts (proving overtaken-response handling deterministically instead of by luck). Unset in
 * normal runs; never reads arguments or data.
 */
function readFaultPlan(): Map<string, number> {
  const plan = new Map<string, number>();
  const raw = process.env.JINN_TEST_FAIL_IPC?.trim();
  if (!raw) return plan;
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.lastIndexOf(":");
    const maybeCount = sep > 0 ? Number(trimmed.slice(sep + 1)) : Number.NaN;
    if (sep > 0 && Number.isInteger(maybeCount) && maybeCount >= 0) {
      plan.set(trimmed.slice(0, sep), maybeCount);
    } else {
      plan.set(trimmed, 1);
    }
  }
  return plan;
}

function readDelayPlan(): Map<string, number> {
  const plan = new Map<string, number>();
  const raw = process.env.JINN_TEST_DELAY_IPC?.trim();
  if (!raw) return plan;
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const sep = trimmed.lastIndexOf(":");
    const maybeMs = sep > 0 ? Number(trimmed.slice(sep + 1)) : Number.NaN;
    if (sep > 0 && Number.isInteger(maybeMs) && maybeMs >= 0) {
      plan.set(trimmed.slice(0, sep), maybeMs);
    }
  }
  return plan;
}

/**
 * Every `invoke` channel of the app goes through this. A request is answered only when it comes
 * from the app's own window: a web page shown in the embedded browser, or any other renderer that
 * reaches these channels, is refused before its arguments are read.
 */
export function createTrustedIpcHandle(isTrustedSender: (sender: WebContents) => boolean): TrustedIpcHandle {
  const faults = readFaultPlan();
  const delays = readDelayPlan();
  return (channel, handler) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      if (!isTrustedSender(event.sender)) throw new Error(REFUSAL);
      const remaining = faults.get(channel);
      if (remaining !== undefined && remaining > 0) {
        faults.set(channel, remaining - 1);
        throw new Error(`模拟读取失败（${channel}）：本次读取没有完成；已有数据与配置未被改动，可以重试。`);
      }
      const delayMs = delays.get(channel);
      if (delayMs !== undefined && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return (handler as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown)(event, ...args);
    });
  };
}
