import { ChevronLeft } from "lucide-react";
import type { ReactElement } from "react";
import { BounceSidebar, type BounceSidebarItem } from "@/components/ui/bounce-sidebar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { buildSettingsSidebarEntries, SETTINGS_GROUPS, SETTINGS_SECTIONS } from "@/lib/settingsSections";
import type { SettingsTabId } from "@/store/useAppStore";

interface SettingsSidebarProps {
  readonly collapsed: boolean;
  readonly activeTab: SettingsTabId;
  /** Human-readable name of the page Settings will return to (e.g. active conversation title or page name). */
  readonly backTargetLabel?: string;
  readonly onSelect: (tab: SettingsTabId) => void;
  /** Returns to the page Settings was opened from. */
  readonly onBack: () => void;
}

/**
 * What the left column holds while Settings is open: the sections themselves, not the conversation
 * list. Back returns to wherever Settings was opened from, so leaving it never loses the person's
 * place.
 */
export function SettingsSidebar({
  collapsed,
  activeTab,
  backTargetLabel,
  onSelect,
  onBack,
}: SettingsSidebarProps): ReactElement {
  const backTooltip = backTargetLabel ? `返回「${backTargetLabel}」` : "返回应用";
  if (collapsed) {
    return (
      <div className="flex h-full flex-col items-center">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="返回应用"
          title={backTooltip}
          onClick={onBack}
          className="mb-3 size-9 rounded-lg text-muted-foreground hover:text-foreground"
        >
          <ChevronLeft className="size-4" />
        </Button>
        <nav aria-label="设置分区" className="flex flex-col items-center gap-1">
          {SETTINGS_GROUPS.map((group, groupIndex) => {
            const members = SETTINGS_SECTIONS.filter((section) => section.group === group.id);
            if (members.length === 0) return null;
            return (
              <div key={group.id} className="flex flex-col items-center gap-1">
                {groupIndex > 0 && <div aria-hidden="true" className="my-1 h-px w-6 bg-border" />}
                {members.map((section) => {
                  const isActive = section.id === activeTab;
                  return (
                    <div key={section.id} className="relative">
                      {isActive && (
                        <span
                          aria-hidden="true"
                          className="absolute top-1/2 -left-1.5 h-4 w-[3px] -translate-y-1/2 rounded-full bg-primary"
                        />
                      )}
                      <Button
                        variant={isActive ? "secondary" : "ghost"}
                        size="icon-sm"
                        aria-label={section.label}
                        aria-current={isActive ? "page" : undefined}
                        title={section.label}
                        onClick={() => onSelect(section.id)}
                        className={cn(
                          "size-9 rounded-lg",
                          isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {section.icon}
                      </Button>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </nav>
      </div>
    );
  }

  const entries = buildSettingsSidebarEntries();
  const items: readonly BounceSidebarItem[] = entries.map((entry) =>
    entry.kind === "heading"
      ? { label: entry.label, heading: true as const }
      : { id: entry.section.id, label: entry.section.label, icon: entry.section.icon },
  );
  const activeIndex = entries.findIndex((entry) => entry.kind === "section" && entry.section.id === activeTab);

  return (
    <div className="flex h-full flex-col">
      <Button
        variant="ghost"
        size="sm"
        aria-label="返回"
        title={backTooltip}
        onClick={onBack}
        className="mb-2 w-full justify-start gap-1.5 rounded-lg px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="size-4 shrink-0" />
        <span className="shrink-0">返回</span>
        {backTargetLabel && (
          <span className="min-w-0 truncate text-[11px] text-muted-foreground/75">· {backTargetLabel}</span>
        )}
      </Button>

      <div className="px-2.5 pb-3">
        <div className="text-[15px] font-semibold tracking-tight">设置</div>
        <div className="text-[11px] text-muted-foreground">模型、能力与数据</div>
      </div>

      <BounceSidebar
        items={items}
        value={activeIndex}
        onChange={(index) => {
          const entry = entries[index];
          if (entry?.kind === "section") onSelect(entry.section.id);
        }}
      />
    </div>
  );
}
