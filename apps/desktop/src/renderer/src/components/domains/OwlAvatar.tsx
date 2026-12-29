import { User } from "lucide-react";
import type { ReactElement } from "react";
import { cn } from "@/lib/cn";

export type OwlAvatarId = string;

export interface OwlAvatarOption {
  readonly id: OwlAvatarId;
  readonly src: string;
}

const AVATAR_MODULES = import.meta.glob<string>(
  "../../assets/avatars/*.{webp,png,jpg,jpeg}",
  { eager: true, import: "default" },
);

function toAvatarId(path: string): string {
  const filename = path.split("/").pop() ?? path;
  return filename.replace(/\.[^.]+$/u, "");
}

export const OWL_AVATARS: readonly OwlAvatarOption[] = Object.entries(AVATAR_MODULES)
  .map(([path, src]) => ({ id: toAvatarId(path), src }))
  .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));

const AVATAR_BY_ID = new Map<string, OwlAvatarOption>(
  OWL_AVATARS.map((option) => [option.id, option]),
);

/** Resolves only explicitly selected avatars present in `assets/avatars`; no built-in defaults. */
export function resolveOwlAvatarId(explicitAvatar?: string | null): OwlAvatarId | null {
  if (!explicitAvatar) return null;
  return AVATAR_BY_ID.has(explicitAvatar) ? explicitAvatar : null;
}

type AvatarSize = "xs" | "sm" | "md" | "lg";

interface OwlAvatarProps {
  readonly avatar?: string | null;
  readonly size?: AvatarSize;
  readonly className?: string;
}

const SIZE_CLASSES: Record<AvatarSize, string> = {
  xs: "size-5 rounded-md",
  sm: "size-7 rounded-lg",
  md: "size-9 rounded-xl",
  lg: "size-12 rounded-2xl",
};

const ICON_SIZE_CLASSES: Record<AvatarSize, string> = {
  xs: "size-3",
  sm: "size-4",
  md: "size-5",
  lg: "size-6",
};

export function OwlAvatar({ avatar, size = "sm", className }: OwlAvatarProps): ReactElement {
  const id = resolveOwlAvatarId(avatar);
  const option = id ? AVATAR_BY_ID.get(id) : undefined;

  if (!option) {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden border border-border/70 bg-surface-recessed text-muted-foreground shadow-xs select-none",
          SIZE_CLASSES[size],
          className,
        )}
        aria-hidden="true"
      >
        <User className={ICON_SIZE_CLASSES[size]} strokeWidth={1.75} />
      </span>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center overflow-hidden border border-black/10 bg-white shadow-xs select-none dark:border-white/10",
        SIZE_CLASSES[size],
        className,
      )}
      aria-hidden="true"
    >
      <img src={option.src} alt="" className="size-full object-cover" draggable={false} />
    </span>
  );
}

interface OwlAvatarPickerProps {
  readonly value?: string | null;
  readonly onChange: (next: OwlAvatarId) => void;
}

export function OwlAvatarPicker({ value, onChange }: OwlAvatarPickerProps): ReactElement {
  if (OWL_AVATARS.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
        暂无可选头像
      </div>
    );
  }

  const active = resolveOwlAvatarId(value);
  return (
    <div className="grid grid-cols-5 gap-2 sm:grid-cols-7">
      {OWL_AVATARS.map((option, index) => {
        const selected = active === option.id;
        return (
          <button
            key={option.id}
            type="button"
            aria-label={`选择头像 ${index + 1}`}
            aria-pressed={selected}
            onClick={() => onChange(option.id)}
            className={cn(
              "flex aspect-square items-center justify-center rounded-xl border p-1 transition-all",
              selected
                ? "border-primary bg-primary/10 ring-2 ring-primary/30"
                : "border-border bg-surface-recessed hover:border-foreground/30 hover:bg-accent",
            )}
          >
            <OwlAvatar avatar={option.id} size="md" className="size-full rounded-lg border-0 shadow-none" />
          </button>
        );
      })}
    </div>
  );
}
