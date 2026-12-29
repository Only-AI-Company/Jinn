import { formatResourceRef, parseResourceRef } from "@shared/resourceRefs";

/** One address inside a message, in either spelling it can arrive in. */
export interface MessageReference {
  readonly start: number;
  readonly end: number;
  /** The canonical `kind:target` the chip speaks. */
  readonly ref: string;
  /** The label the main process wrote beside a rendered address, kept only as a display fallback. */
  readonly label?: string;
}

/**
 * Messages carry two spellings of the same address: the canonical `{{kind:target}}` a person sent,
 * and the rendered `[kind:target｜label]` the main process gives the model and therefore keeps in
 * history. Both become the same chip when shown; anything that is not a defined address stays text.
 */
const MESSAGE_REF = /\{\{([a-z][a-z-]*):([^{}\n]+)\}\}|\[([a-z][a-z-]*):([^\]\n|｜]+)[|｜]([^\]\n]*)\]/g;

export function findMessageReferences(text: string): readonly MessageReference[] {
  const found: MessageReference[] = [];
  // A fresh pattern per call: a shared global regex would carry `lastIndex` between renders.
  const pattern = new RegExp(MESSAGE_REF.source, "g");
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const kind = match[1] ?? match[3];
    const target = match[2] ?? match[4];
    if (!kind || !target) continue;
    const parsed = parseResourceRef(`${kind}:${target}`);
    if (!parsed) continue;
    const reference: MessageReference = {
      start: match.index,
      end: match.index + match[0].length,
      ref: formatResourceRef(parsed),
    };
    const label = match[5]?.trim();
    found.push(label ? { ...reference, label } : reference);
  }
  return found;
}
