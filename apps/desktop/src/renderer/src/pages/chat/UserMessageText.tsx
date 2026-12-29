import { Fragment, type ReactNode } from "react";
import { ResourceChip } from "@/components/domains/ResourceChip";
import { findMessageReferences } from "@/lib/messageRefs";

/**
 * The person's own message, with the addresses in it shown as what they are. A message sent here
 * carries `{{kind:target}}`; the same message read back from history carries the rendered
 * `[kind:target｜label]` the model was given. Both are the same chip, so a reopened conversation
 * never shows the internal spelling. A forwarded inbox batch is still a list of addresses.
 */
export function UserMessageText({ text }: { readonly text: string }): ReactNode {
  const references = findMessageReferences(text);
  if (references.length === 0) return text;

  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const reference of references) {
    if (reference.start > last) {
      nodes.push(<Fragment key={key++}>{text.slice(last, reference.start)}</Fragment>);
    }
    nodes.push(<ResourceChip key={key++} ref={reference.ref} fallbackLabel={reference.label} />);
    last = reference.end;
  }
  if (last < text.length) nodes.push(<Fragment key={key++}>{text.slice(last)}</Fragment>);
  return <>{nodes}</>;
}
