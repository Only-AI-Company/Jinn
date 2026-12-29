import { drainStartupWarnings, onStartupWarning, type StartupWarning } from "./storage/atomicJsonStore";
import type { AppNoticeBoard } from "./lifecycle/appNotices";

/**
 * Tells the person which configuration files could not be read and were replaced by defaults — with
 * where the original bytes were kept. Once for what boot found, and then each one found later: a
 * file is often first read at the moment it is needed (the partners when a turn lists them, the
 * enabled models when one is picked). Never a crash, never silent: the stores keep running, but
 * the person is the one to decide what the lost settings should be.
 *
 * It is a card in the app, not a dialog in front of it: nothing about it needs an answer before
 * anything else can go on.
 *
 * Returns what stops the watching, for tests; the app watches for as long as it runs.
 */
export function watchStartupWarnings(notices: AppNoticeBoard): () => void {
  const show = (warnings: readonly StartupWarning[]): void => {
    if (warnings.length === 0) return;
    notices.post({
      title: "配置文件异常，已改用默认值",
      body: `${warnings.map((warning) => warning.message).join("；")}原文件已备份至数据目录。`,
      action: "open-data-dir",
      actionLabel: "打开数据目录",
    });
  };
  show(drainStartupWarnings());
  return onStartupWarning((warning) => show([warning]));
}
