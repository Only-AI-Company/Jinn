import { Blocks, FileCode2, Globe, Package, Puzzle, Server, Terminal, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import type { ManagedExtensionInfo } from "@shared/domain";
import { cn } from "@/lib/cn";

type SourceKind = ManagedExtensionInfo["sourceKind"];

/** One icon per source: the groups are told apart at a glance, before a word is read. */
const SOURCE_ICONS: Readonly<Record<Exclude<SourceKind, "mcp-server">, LucideIcon>> = {
  "official-optional": Puzzle,
  "jinn-builtin": Blocks,
  "community-package": Package,
  "local-extension": FileCode2,
};

interface ExtensionIconTileProps {
  readonly sourceKind: SourceKind;
  /** For a server: where it runs, which is what its icon shows. */
  readonly transport?: "remote" | "local";
  /** `accent` for what the person changes on this page; `neutral` for what is only offered. */
  readonly tone?: "accent" | "neutral";
  readonly className?: string;
}

/**
 * The small square at the left of a list row: one icon for where the thing comes from. Shared by the
 * extension rows, their detail page and the MCP rows, so the three lists read as one family.
 */
export function ExtensionIconTile({ sourceKind, transport, tone = "accent", className }: ExtensionIconTileProps): ReactElement {
  const Icon = iconFor(sourceKind, transport);
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-md",
        tone === "accent" ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground",
        className,
      )}
    >
      <Icon className="size-4" />
    </span>
  );
}

function iconFor(sourceKind: SourceKind, transport: "remote" | "local" | undefined): LucideIcon {
  if (sourceKind === "mcp-server") return transport === "remote" ? Globe : transport === "local" ? Terminal : Server;
  return SOURCE_ICONS[sourceKind];
}
