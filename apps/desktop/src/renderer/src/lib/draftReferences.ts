import type { PartnerConfig } from "@shared/domain";

/**
 * A label the composer put in the draft, and the address it stands for. The draft keeps the label
 * (what a person reads and edits); the address is restored when the message is sent, so a partner
 * renamed while the draft waited still resolves to the same stable id.
 */
export interface DraftReference {
  readonly text: string;
  readonly ref: string;
}

const RESOURCE_TOKEN = /\{\{([a-z][a-z-]*):([^{}\n]+)\}\}/g;
const PARTNER_TOKEN = /\{\{partner:([^{}\n]+)\}\}/g;
const RENDERED_TOKEN = /\[([a-z][a-z-]*):([^\]\n|｜]+)[|｜]([^\]\n]*)\]/g;
const AGENT_TOKEN = /\{\{agent\}\}/g;

function partnerNames(partners: readonly PartnerConfig[]): Map<string, string> {
  return new Map(partners.map((partner) => [partner.id, partner.name] as const));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Restores every label the composer inserted into its canonical address. Labels are replaced
 * longest-first so `@Bob · Business` is never cut by a shorter `@Bob`. A label the person edited or
 * deleted no longer matches, and stays ordinary text.
 */
export function expandDraftReferences(text: string, references: readonly DraftReference[]): string {
  const ordered = [...references].sort((a, b) => b.text.length - a.text.length);
  let expanded = text;
  for (const reference of ordered) {
    if (!reference.text) continue;
    expanded = expanded.split(reference.text).join(reference.ref);
  }
  return expanded;
}

/**
 * `@名字` typed or left over from an older draft is a partner mention too. Names are matched
 * longest-first and only when not followed by a word character, so `@Bob` never eats `@Bobby`.
 */
export function expandPartnerMentions(text: string, partners: readonly PartnerConfig[]): string {
  const ordered = partners
    .filter((partner) => partner.name.trim().length > 0)
    .sort((a, b) => b.name.length - a.name.length);
  let expanded = text;
  for (const partner of ordered) {
    const needle = `@${partner.name}`;
    const token = new RegExp(`${escapeRegExp(needle)}(?![\\p{L}\\p{N}_])`, "gu");
    expanded = expanded.replace(token, `{{partner:${partner.id}}}`);
  }
  return expanded;
}

/**
 * What a person should read where addresses were written. Partners become `@名字`; the other kinds
 * have no label available outside their domain, so their token is dropped rather than shown raw.
 * Used for existing thread titles, which were captured from older drafts that still held addresses.
 */
export function displayResourceText(text: string, partners: readonly PartnerConfig[]): string {
  const names = partnerNames(partners);
  const agentName = partners.find((partner) => partner.role === "boss")?.name ?? partners[0]?.name ?? "主 Agent";
  return text
    // What history kept is the rendered form; its label is readable even for kinds this module
    // cannot look up, so keep it rather than dropping the whole address.
    .replace(RENDERED_TOKEN, (_match, kind: string, target: string, label: string) => {
      if (kind === "partner") {
        const name = names.get(target.trim()) ?? label.trim();
        return name ? `@${name}` : "";
      }
      return label.trim();
    })
    .replace(AGENT_TOKEN, agentName)
    // A legacy title may carry a label inside the canonical token; use the live name, else that label.
    .replace(PARTNER_TOKEN, (_match, target: string) => {
      const [idPart, ...labelParts] = String(target).split(/[|｜]/);
      const name = names.get((idPart ?? "").trim()) ?? labelParts.join("｜").trim();
      return name ? `@${name}` : "";
    })
    .replace(RESOURCE_TOKEN, " ")
    // An address cut off at the end of a stored title must not leak its opening braces.
    .replace(/\{\{[^\n}]*$/, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A thread title never carries raw address syntax; an empty result keeps the old neutral title. */
export function displayThreadTitle(title: string, partners: readonly PartnerConfig[]): string {
  return displayResourceText(title, partners) || "新对话";
}
