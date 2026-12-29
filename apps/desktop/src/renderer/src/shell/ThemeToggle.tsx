import { Moon, Sun } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { useAppStore } from "@/store/useAppStore";

/** The one-click day/night switch beside Settings; it writes an explicit theme, not "system". */
export function ThemeToggle(): ReactElement {
  const theme = useAppStore((state) => state.config?.theme ?? "system");
  const updateConfig = useAppStore((state) => state.updateConfig);
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  const toggle = (): void => {
    // Read what is actually on screen, so a system theme switches from its current side.
    const onScreenDark = document.documentElement.dataset.theme === "dark";
    void updateConfig({ theme: onScreenDark ? "light" : "dark" });
  };

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={dark ? "切换到浅色模式" : "切换到深色模式"}
      title={dark ? "切换到浅色模式" : "切换到深色模式"}
      onClick={toggle}
      className="rounded-lg text-muted-foreground hover:text-foreground"
    >
      {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </Button>
  );
}
