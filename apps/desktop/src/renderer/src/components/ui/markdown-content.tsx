import { WrapText } from "lucide-react";
import { type ExtraProps, Streamdown, defaultRemarkPlugins, type Components } from "streamdown";
import { cloneElement, isValidElement, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactElement } from "react";
import { createPortal } from "react-dom";
import remarkBreaks from "remark-breaks";
import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";
import { protectCitationTokens, remarkJinnCitations } from "@shared/remarkJinnCitations";
import { GmailDraftCard, extractGmailDraftBlock } from "@/components/domains/GmailDraftCard";
import { MarkdownTableZoom } from "@/components/domains/MarkdownTableZoom";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { MarkdownLink } from "@/components/domains/MarkdownLink";
import { extractShellBlock, ShellCodeActions } from "@/components/domains/ShellCodeActions";
import { cn } from "@/lib/cn";

export interface MarkdownContentProps {
  readonly content: string;
  readonly className?: string;
}

/** `{{kind:target}}` becomes this tag in the remark pass; here it becomes the same chip every page uses. */
function CitationTag(props: Record<string, unknown> & ExtraProps): ReactElement | null {
  // The sanitizer works on hast property names (`dataRef`); the JSX runtime may hand it over as
  // `data-ref`. Accept either so the address is not lost between the two spellings.
  const raw = props["data-ref"] ?? props.dataRef;
  const parsed = typeof raw === "string" ? parseResourceRef(raw) : null;
  // Normalize here too: a hand-written HTML tag may carry spaces the address grammar trims.
  return parsed ? <ResourceChip ref={formatResourceRef(parsed)} /> : null;
}

/** Wraps Streamdown's code block `<pre>` to render Gmail draft cards or portal Word-Wrap & Shell Run actions. */
function PreBlock({ children, node: _node, className }: ComponentPropsWithoutRef<"pre"> & ExtraProps): ReactElement {
  const gmailDraftRaw = extractGmailDraftBlock(children);
  const shellCode = gmailDraftRaw === null ? extractShellBlock(children) : null;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  const [wrapped, setWrapped] = useState(false);

  useLayoutEffect(() => {
    if (gmailDraftRaw !== null || !containerRef.current) {
      setActionsHost(null);
      return;
    }
    setActionsHost(containerRef.current.querySelector<HTMLElement>('[data-streamdown="code-block-actions"]'));
  }, [shellCode, gmailDraftRaw]);

  if (gmailDraftRaw !== null) {
    return <GmailDraftCard raw={gmailDraftRaw} />;
  }

  const body = isValidElement(children)
    ? cloneElement(children as ReactElement<Record<string, unknown>>, { "data-block": "true" })
    : children;
  return (
    <div ref={containerRef} data-jinn-wrap={wrapped ? "true" : undefined} className={className}>
      {body}
      {actionsHost &&
        createPortal(
          <>
            {shellCode && <ShellCodeActions code={shellCode} />}
            <button
              type="button"
              aria-label={wrapped ? "关闭自动换行" : "开启自动换行"}
              title={wrapped ? "关闭自动换行" : "开启自动换行"}
              onClick={() => setWrapped((v) => !v)}
              className={cn(
                "cursor-pointer p-1 transition-all",
                wrapped ? "text-primary" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <WrapText className="size-3.5" />
            </button>
          </>,
          actionsHost,
        )}
    </div>
  );
}

const COMPONENTS: Components = { "jinn-ref": CitationTag, pre: PreBlock, a: MarkdownLink };
// `rehype-sanitize` matches property names, not attribute spellings: `data-ref` is `dataRef` there.
const ALLOWED_TAGS = { "jinn-ref": ["dataRef"] };
const LITERAL_TAGS = ["jinn-ref"];
const LINK_SAFETY = { enabled: false };
// The table fullscreen overlay is a portal above the native WebContentsView and does not go through
// OverlayGuard; keep copy/download and drop the one control that cannot be guarded here.
const CONTROLS = { table: { fullscreen: false } } as const;
const TRANSLATIONS = {
  copied: "已复制",
  copyCode: "复制代码",
  copyLink: "复制链接",
  copyTable: "复制表格",
  copyTableAsCsv: "复制为 CSV",
  copyTableAsMarkdown: "复制为 Markdown",
  copyTableAsTsv: "复制为 TSV",
  downloadTable: "下载表格",
  downloadTableAsCsv: "下载为 CSV",
  downloadTableAsMarkdown: "下载为 Markdown",
  exitFullscreen: "退出全屏",
  openExternalLink: "打开外部链接",
  openLink: "打开链接",
  tableFormatCsv: "CSV",
  tableFormatMarkdown: "Markdown",
  tableFormatTsv: "TSV",
  viewFullscreen: "全屏查看",
};

/**
 * Markdown from the model and from pages, rendered by Streamdown — the streaming-oriented
 * `react-markdown` replacement used by Vercel's AI Elements. It brings GFM tables, safe HTML
 * handling and copy/download controls instead of a hand-written parser.
 *
 * The only thing this file adds is the system's own citation spelling: `{{kind:target}}` is turned
 * into a `ResourceChip`, so file, inbox, URL and thread citations all share one rendered form.
 */
export function MarkdownContent({ content, className }: MarkdownContentProps): ReactElement {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  // Protect citations before GFM sees the text: a bare `https://…}}` would otherwise autolink.
  const { text, refs } = useMemo(() => protectCitationTokens(content), [content]);
  const remarkPlugins = useMemo(
    // The old renderer kept a single newline as a line break; CommonMark would join it into one
    // paragraph. `remark-breaks` keeps the answer readable the way the model wrote it.
    () => [...Object.values(defaultRemarkPlugins), remarkBreaks, remarkJinnCitations(refs)],
    [refs],
  );

  return (
    <div ref={wrapperRef} className="min-w-0">
      <Streamdown
        className={cn(
          "text-[13px] break-words text-foreground",
          // Streamdown ships prose-scale spacing; the chat column is 13px and wants the tight rhythm
          // the rest of the app uses. Descendant variants beat its utility classes on specificity.
          "space-y-0",
          "[&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-[16px] [&_h1]:font-semibold [&_h1]:tracking-tight",
          "[&_h2]:mt-3.5 [&_h2]:mb-1.5 [&_h2]:text-[14.5px] [&_h2]:font-semibold [&_h2]:tracking-tight",
          "[&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-[13.5px] [&_h3]:font-semibold",
          "[&_h4]:mt-2 [&_h4]:mb-1 [&_h4]:text-[13px] [&_h4]:font-semibold",
          "[&_h5]:mt-2 [&_h5]:mb-1 [&_h5]:text-[13px] [&_h5]:font-semibold",
          "[&_h6]:mt-2 [&_h6]:mb-1 [&_h6]:text-[13px] [&_h6]:font-semibold",
          "[&_p]:my-2 [&_p]:leading-[1.65]",
          "[&_ul]:my-1.5 [&_ul]:list-outside [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5",
          "[&_ol]:my-1.5 [&_ol]:list-outside [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-5",
          "[&_li]:my-0 [&_li]:py-0",
          "[&_blockquote]:my-2 [&_blockquote]:border-s-2 [&_blockquote]:border-primary/50 [&_blockquote]:ps-3 [&_blockquote]:text-[12.5px] [&_blockquote]:not-italic [&_blockquote]:text-muted-foreground",
          "[&_hr]:my-3",
          "[&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-[12px] [&_th]:whitespace-nowrap",
          "[&_td]:max-w-[260px] [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:align-top [&_td]:text-[12px] [&_td]:break-words",
          "[&_code]:text-[12px]",
          className,
        )}
        remarkPlugins={remarkPlugins}
        components={COMPONENTS}
        allowedTags={ALLOWED_TAGS}
        literalTagContent={LITERAL_TAGS}
        linkSafety={LINK_SAFETY}
        controls={CONTROLS}
        translations={TRANSLATIONS}
      >
        {text}
      </Streamdown>
      <MarkdownTableZoom hostRef={wrapperRef} contentKey={text} />
    </div>
  );
}
