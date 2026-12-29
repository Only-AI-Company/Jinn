import { Settings } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/useAppStore";
import { ThemeToggle } from "./ThemeToggle";

/** System preferences only; work destinations belong in the primary navigation. */
export function SidebarFooter(): ReactElement {
  const setPage = useAppStore((state) => state.setPage);

  return (
    <div className="mt-2 flex items-center pt-1.5">
      <div className="flex items-center gap-0.5">
        <ThemeToggle />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="设置"
          title="设置"
          onClick={() => setPage("settings")}
          className="rounded-lg text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.06]"
        >
          <Settings className="size-4" />
        </Button>
      </div>
    </div>
  );
}
