import { Folder } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { ThemeSelector } from "@/components/ui/theme-selector";
import { getJinnApi } from "@/lib/bridge";

interface AppearanceTabProps {
  readonly theme: string | null | undefined;
  readonly onThemeChange: (next: string) => void;
}

/** Appearance & directories tab content. */
export function AppearanceTab({ theme, onThemeChange }: AppearanceTabProps): ReactElement {
  return (
    <>
      <div className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="text-[14px] font-semibold tracking-tight">外观主题</div>
        <ThemeSelector value={theme} onChange={onThemeChange} />
      </div>

      <div className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex items-center gap-2 text-[14px] font-semibold tracking-tight">
          <Folder className="size-4 text-muted-foreground" />
          <span>系统目录与工作目录分工</span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          系统配置、长期记忆与技能存放在 <code className="rounded bg-background/85 px-1.5 py-0.5 font-mono text-[11px]">~/.jinn/</code>；密钥库、浏览器登录态与本地数据库统一存放在本机应用数据目录；个人项目与资产工作目录由你在对话输入栏或长期目标中按需手动选择，系统不会自动生成或强制绑定全局默认工作区。
        </p>
        <div className="flex flex-wrap gap-2 pt-1">
          <Button
            size="xs"
            variant="ghost"
            className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
            onClick={() => void getJinnApi()?.memory.openHomeDir()}
          >
            打开 ~/.jinn
          </Button>
          <Button
            size="xs"
            variant="ghost"
            className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium text-foreground/85 hover:bg-background hover:text-foreground"
            onClick={() => void getJinnApi()?.settings.openDataDir()}
          >
            打开本地数据目录
          </Button>
        </div>
      </div>
    </>
  );
}
