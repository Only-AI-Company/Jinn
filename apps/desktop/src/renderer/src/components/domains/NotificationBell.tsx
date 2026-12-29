import { Bell } from "lucide-react";
import { useEffect, type ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/useAppStore";

/** The top-right bell: one number for everything that waits, and one click to the short list. */
export function NotificationBell(): ReactElement {
  const unread = useAppStore((state) => state.notificationUnread);
  const load = useAppStore((state) => state.loadNotifications);
  const setOpen = useAppStore((state) => state.setNotificationOpen);

  useEffect(() => {
    void load(true);
  }, [load]);

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="通知"
      title={unread > 0 ? `${unread} 条通知` : "通知"}
      onClick={() => setOpen(true)}
      className="relative text-muted-foreground hover:text-foreground"
    >
      <Bell className="size-3.5" />
      {unread > 0 && (
        <span className="absolute -top-0.5 -right-0.5 flex min-w-[14px] items-center justify-center rounded-full bg-foreground/85 px-1 text-[9px] font-semibold leading-[14px] text-background">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Button>
  );
}
