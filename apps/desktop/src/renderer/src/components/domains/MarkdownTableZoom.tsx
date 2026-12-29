import { Maximize2 } from "lucide-react";
import { Fragment, useEffect, useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { MarkdownLink } from "@/components/domains/MarkdownLink";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useOverlayGuard } from "@/store/overlayRegistry";

interface MarkdownTableZoomProps {
  readonly hostRef: RefObject<HTMLDivElement | null>;
  readonly contentKey: string;
}

interface TablePortalTarget {
  readonly id: number;
  readonly toolbar: HTMLElement;
  readonly table: HTMLTableElement;
}

type CellSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "strong"; readonly children: readonly CellSegment[] }
  | { readonly kind: "em"; readonly children: readonly CellSegment[] }
  | { readonly kind: "link"; readonly href: string; readonly text: string }
  | { readonly kind: "br" };

interface ExtractedCell {
  readonly isHeader: boolean;
  readonly colSpan: number;
  readonly rowSpan: number;
  readonly align?: "left" | "center" | "right";
  readonly segments: readonly CellSegment[];
}

interface ExtractedTable {
  readonly headers: readonly (readonly ExtractedCell[])[];
  readonly rows: readonly (readonly ExtractedCell[])[];
}

function isSafeHttpHref(href: string | null): href is string {
  if (!href) return false;
  return /^https?:\/\//iu.test(href.trim());
}

function extractSegments(node: Node): readonly CellSegment[] {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? "";
    return text ? [{ kind: "text", text }] : [];
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return [];
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "br") return [{ kind: "br" }];
  if (tag === "code") {
    const text = el.textContent ?? "";
    return text ? [{ kind: "code", text }] : [];
  }
  if (tag === "a") {
    const href = el.getAttribute("href");
    const text = el.textContent ?? href ?? "";
    if (isSafeHttpHref(href)) return [{ kind: "link", href: href.trim(), text }];
    return text ? [{ kind: "text", text }] : [];
  }
  const children = Array.from(el.childNodes).flatMap(extractSegments);
  if (tag === "strong" || tag === "b") return [{ kind: "strong", children }];
  if (tag === "em" || tag === "i") return [{ kind: "em", children }];
  return children;
}

function extractRow(tr: HTMLTableRowElement): readonly ExtractedCell[] {
  const cells: ExtractedCell[] = [];
  for (const child of Array.from(tr.children)) {
    const tag = child.tagName.toLowerCase();
    if (tag !== "th" && tag !== "td") continue;
    const cell = child as HTMLTableCellElement;
    const rawAlign = cell.getAttribute("align") || cell.style.textAlign;
    const align = rawAlign === "center" || rawAlign === "right" || rawAlign === "left" ? rawAlign : undefined;
    cells.push({
      isHeader: tag === "th",
      colSpan: Math.max(1, cell.colSpan || 1),
      rowSpan: Math.max(1, cell.rowSpan || 1),
      align,
      segments: Array.from(cell.childNodes).flatMap(extractSegments),
    });
  }
  return cells;
}

function extractTable(table: HTMLTableElement): ExtractedTable {
  const headers: (readonly ExtractedCell[])[] = [];
  const rows: (readonly ExtractedCell[])[] = [];
  if (table.tHead) {
    for (const tr of Array.from(table.tHead.rows)) headers.push(extractRow(tr));
  }
  if (table.tBodies.length > 0) {
    for (const tbody of Array.from(table.tBodies)) {
      for (const tr of Array.from(tbody.rows)) rows.push(extractRow(tr));
    }
  } else if (headers.length === 0) {
    for (const tr of Array.from(table.rows)) rows.push(extractRow(tr));
  }
  if (table.tFoot) {
    for (const tr of Array.from(table.tFoot.rows)) rows.push(extractRow(tr));
  }
  return { headers, rows };
}

function renderSegments(segments: readonly CellSegment[], keyPrefix: string): ReactNode {
  return segments.map((seg, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (seg.kind) {
      case "text":
        return <Fragment key={key}>{seg.text}</Fragment>;
      case "br":
        return <br key={key} />;
      case "code":
        return (
          <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
            {seg.text}
          </code>
        );
      case "strong":
        return <strong key={key}>{renderSegments(seg.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderSegments(seg.children, key)}</em>;
      case "link":
        return (
          <MarkdownLink key={key} href={seg.href}>
            {seg.text}
          </MarkdownLink>
        );
    }
  });
}

/**
 * Portals an OverlayGuard-protected "放大查看" button into every Streamdown table toolbar,
 * preserving Streamdown's native Copy/Download controls while rendering wide tables via structured
 * React nodes (zero `dangerouslySetInnerHTML`, preserving `MarkdownLink` security guards) in a
 * 90vw Radix Dialog above the native WebContentsView.
 */
export function MarkdownTableZoom({ hostRef, contentKey }: MarkdownTableZoomProps): ReactElement {
  const [targets, setTargets] = useState<readonly TablePortalTarget[]>([]);
  const [expandedTable, setExpandedTable] = useState<ExtractedTable | null>(null);

  const open = expandedTable !== null;
  useOverlayGuard(open);

  useEffect(() => {
    const root = hostRef.current;
    if (!root) {
      setTargets([]);
      return;
    }
    const wrappers = root.querySelectorAll<HTMLElement>('[data-streamdown="table-wrapper"]');
    const next: TablePortalTarget[] = [];
    wrappers.forEach((wrapper, idx) => {
      const table = wrapper.querySelector<HTMLTableElement>('table[data-streamdown="table"]');
      const toolbar = wrapper.firstElementChild as HTMLElement | null;
      if (!table || !toolbar || toolbar.contains(table)) return;
      next.push({ id: idx, toolbar, table });
    });
    setTargets(next);
  }, [hostRef, contentKey]);

  return (
    <>
      {targets.map(({ id, toolbar, table }) =>
        createPortal(
          <button
            key={id}
            type="button"
            aria-label="放大查看表格"
            title="放大查看表格"
            onClick={() => setExpandedTable(extractTable(table))}
            className="cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground"
          >
            <Maximize2 className="size-3.5" />
          </button>,
          toolbar,
        ),
      )}

      <Dialog open={open} onOpenChange={(next) => !next && setExpandedTable(null)}>
        <DialogContent className="flex max-h-[86dvh] flex-col overflow-hidden sm:max-w-[90vw]">
          <DialogHeader>
            <DialogTitle className="text-sm">表格宽屏视图</DialogTitle>
          </DialogHeader>
          <DialogBody className="jinn-md-scroll flex-1 overflow-auto">
            {expandedTable && (
              <table className="w-full border-collapse">
                {expandedTable.headers.length > 0 && (
                  <thead>
                    {expandedTable.headers.map((row, rowIdx) => (
                      <tr key={`h-${rowIdx}`}>
                        {row.map((cell, cellIdx) => (
                          <th
                            key={`h-${rowIdx}-${cellIdx}`}
                            colSpan={cell.colSpan}
                            rowSpan={cell.rowSpan}
                            style={cell.align ? { textAlign: cell.align } : undefined}
                            className="border-b border-border bg-muted/40 px-3 py-2 text-left text-xs font-medium whitespace-nowrap"
                          >
                            {renderSegments(cell.segments, `h-${rowIdx}-${cellIdx}`)}
                          </th>
                        ))}
                      </tr>
                    ))}
                  </thead>
                )}
                <tbody>
                  {expandedTable.rows.map((row, rowIdx) => (
                    <tr key={`r-${rowIdx}`}>
                      {row.map((cell, cellIdx) => {
                        const key = `r-${rowIdx}-${cellIdx}`;
                        const content = renderSegments(cell.segments, key);
                        return cell.isHeader ? (
                          <th
                            key={key}
                            colSpan={cell.colSpan}
                            rowSpan={cell.rowSpan}
                            style={cell.align ? { textAlign: cell.align } : undefined}
                            className="border-b border-border bg-muted/40 px-3 py-2 text-left text-xs font-medium whitespace-nowrap"
                          >
                            {content}
                          </th>
                        ) : (
                          <td
                            key={key}
                            colSpan={cell.colSpan}
                            rowSpan={cell.rowSpan}
                            style={cell.align ? { textAlign: cell.align } : undefined}
                            className="border-b border-border/60 px-3 py-2 align-top text-xs"
                          >
                            {content}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
