import type { InboxItemRecord, InboxPart } from "./domain";
import { formatResourceRef } from "./resourceRefs";

/** How much of one item's body travels inline; the rest is read from the item itself. */
const INLINE_LIMIT_SINGLE = 4000;
const INLINE_LIMIT_BATCH = 800;
/** How many items of a larger batch travel inline; the rest are read by id only where needed. */
const INLINE_BLOCKS = 20;

export interface InboxForwardBlock {
  /** The canonical `inbox:<id>` address, carried in the envelope header for the UI and for citations. */
  readonly ref: string;
  /** What the model is told this data is, e.g. `收件箱：Gmail：标题`. */
  readonly source: string;
  readonly content: string;
}

export interface InboxForwardTurn {
  /**
   * The trusted text. It names each item by its address, never by its title: a mail subject is
   * external data and must stay inside the untrusted blocks. The model gets the title there and
   * from `inbox_read`.
   */
  readonly text: string;
  readonly blocks: readonly InboxForwardBlock[];
}

export interface InboxForwardOptions {
  /** The person-facing source name (Gmail, RSS, …), resolved by the caller's own source list. */
  readonly sourceName: (item: InboxItemRecord) => string;
  readonly inlineLimitSingle?: number;
  readonly inlineLimitBatch?: number;
  readonly inlineBlocks?: number;
}

function partText(part: InboxPart): string {
  switch (part.kind) {
    case "url":
      return `链接：${part.url}`;
    case "text":
      return part.text;
    default:
      return `[${part.kind}]`;
  }
}

/**
 * One shape for every "hand this inbox item to the agent" entry point: a single item, a selected
 * batch, or a future surface. The address format is the host's `inbox:<id>` for every source, so a
 * new inbox plugin never defines a citation format of its own.
 */
export function buildInboxForwardTurn(
  items: readonly InboxItemRecord[],
  options: InboxForwardOptions,
): InboxForwardTurn {
  if (items.length === 0) return { text: "", blocks: [] };

  const single = items.length === 1;
  const limit = single
    ? (options.inlineLimitSingle ?? INLINE_LIMIT_SINGLE)
    : (options.inlineLimitBatch ?? INLINE_LIMIT_BATCH);
  const sourceNames = Array.from(new Set(items.map(options.sourceName))).join("、");
  const refs = items.map((item) => formatResourceRef({ kind: "inbox", target: item.id }));
  const lines = refs.map((ref) => `- {{${ref}}}`);
  const text = single
    ? `请帮我处理收件箱条目 {{${refs[0]}}}（来源：${sourceNames}）。`
    : `请帮我批量处理以下 ${items.length} 条收件箱条目（来源：${sourceNames}）。这些消息通常是同一类型，请先判断它们的共同点并按同一流程统一处理；需要完整内容时用 inbox_read 逐条读取。\n\n${lines.join("\n")}`;

  const inlineItems = single ? items : items.slice(0, options.inlineBlocks ?? INLINE_BLOCKS);
  const blocks = inlineItems.map((item) => {
    const full = item.parts.map(partText).join("\n");
    return {
      ref: formatResourceRef({ kind: "inbox", target: item.id }),
      source: `收件箱：${options.sourceName(item)}：${item.title}`,
      content: `条目 id：${item.id}\n标题：${item.title}\n${
        full.length > limit
          ? `${full.slice(0, limit)}\n（内容过长已截断，完整内容请用 inbox_read 读取 ${item.id}）`
          : full
      }`,
    };
  });

  return { text, blocks };
}
