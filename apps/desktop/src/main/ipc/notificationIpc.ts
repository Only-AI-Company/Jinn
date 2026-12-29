import { NOTIFICATION_KINDS, type NotificationKind } from "@shared/notifications";
import type { NotificationService } from "../notifications/notificationService";
import type { TrustedIpcHandle } from "./trustedHandle";

export interface NotificationIpcDeps {
  readonly service: NotificationService;
}

export function registerNotificationIpcHandlers(deps: NotificationIpcDeps, handle: TrustedIpcHandle): void {
  handle("jinn:notifications:page", (_event, limit?: number, offset?: number) =>
    deps.service.page(limit, offset),
  );
  handle("jinn:notifications:dismiss", (_event, id: string) => {
    deps.service.dismiss(id);
  });
  handle("jinn:notifications:dismiss-all", () => deps.service.dismissAll());
  handle("jinn:notifications:restore", (_event, ids: readonly string[]) => {
    deps.service.restore(ids);
  });
  // A kind the app does not have is dropped at the door: it names no row, and must not widen what is asked for.
  const known = (kinds: readonly string[]): readonly NotificationKind[] =>
    kinds.filter((kind): kind is NotificationKind => (NOTIFICATION_KINDS as readonly string[]).includes(kind));
  handle("jinn:notifications:threads-unread", (_event, kinds: readonly string[]) =>
    deps.service.unreadThreadRefs(known(kinds)),
  );
  handle("jinn:notifications:mark-seen", (_event, threadId: string, kinds: readonly string[]) => {
    deps.service.dismissSeen(threadId, known(kinds));
  });
}
