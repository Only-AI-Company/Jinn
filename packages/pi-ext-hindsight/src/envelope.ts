/**
 * The least of a Jinn prompt envelope this package must read to tell the person's own words from
 * what travelled beside them.
 *
 * The host writes the envelope, and its encoder is the authority on the format
 * (`apps/desktop/src/main/pi/envelope.ts`): a trusted header, then exactly `textLength` characters
 * of the person's text, then anything from outside — an inbox item, an attachment — each in a block
 * of its own. A package may not import the host's code, so this reads the way the host's decoder
 * does and no more: only the first header, and only the exact `textLength` prefix after it. It never
 * looks for a closing tag, so a tag forged inside outside material — or typed by the person — is
 * never taken for the header.
 *
 * A change to the format is made in the host and mirrored here; `hindsight-extension.test.ts` encodes
 * with the host and decodes with this, so the two cannot drift apart unnoticed.
 */

const ENVELOPE_PREFIX = "<!--JINN_ENVELOPE_V1:";
const ENVELOPE_SUFFIX = "-->";

/** Who started the turn, as the host records it. `steer` is the person adding to a turn already going. */
export type PromptSource = "user" | "steer" | "rhythm" | "worker_callback" | "inbox" | "partner_job";

const SOURCES: readonly PromptSource[] = ["user", "steer", "rhythm", "worker_callback", "inbox", "partner_job"];

function isPromptSource(value: unknown): value is PromptSource {
  return typeof value === "string" && (SOURCES as readonly unknown[]).includes(value);
}

export interface DecodedPrompt {
  /** The text the turn was started with, without the header and without anything from outside. Empty when `readable` is false. */
  readonly text: string;
  readonly source: PromptSource;
  /**
   * False when the text opens like an envelope and could not be read as one. Nothing in it may then
   * be taken for the person's words.
   */
  readonly readable: boolean;
  /** True when anything from outside came along: an untrusted block, an attachment, an image. */
  readonly carriesOutside: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The header between the prefix and the first suffix; `null` when there is none that parses. */
function readHeader(rawText: string): Record<string, unknown> | null {
  const suffixIndex = rawText.indexOf(ENVELOPE_SUFFIX, ENVELOPE_PREFIX.length);
  if (suffixIndex === -1) return null;
  try {
    const parsed: unknown = JSON.parse(rawText.slice(ENVELOPE_PREFIX.length, suffixIndex));
    return isRecord(parsed) ? parsed : null;
  } catch {
    // Not JSON, so not a header. The caller answers for it: the prompt is reported as unreadable.
    return null;
  }
}

function listOf(header: Record<string, unknown>, key: string): readonly unknown[] {
  const value = header[key];
  return Array.isArray(value) ? value : [];
}

function unreadable(): DecodedPrompt {
  return { text: "", source: "user", readable: false, carriesOutside: false };
}

/** Reads a prompt the way the model received it: the person's text, who started the turn, and whether anything from outside came with it. */
export function decodePrompt(rawText: string): DecodedPrompt {
  if (!rawText.startsWith(ENVELOPE_PREFIX)) {
    return { text: rawText, source: "user", readable: true, carriesOutside: false };
  }

  const header = readHeader(rawText);
  const textLength = header?.textLength;
  if (!header || header.v !== 1 || typeof textLength !== "number" || !Number.isInteger(textLength) || textLength < 0) {
    return unreadable();
  }
  const source = isPromptSource(header.source) ? header.source : null;
  if (!source) return unreadable();

  let bodyStart = rawText.indexOf(ENVELOPE_SUFFIX, ENVELOPE_PREFIX.length) + ENVELOPE_SUFFIX.length;
  if (rawText[bodyStart] === "\n") bodyStart += 1;
  // The header promises that many characters of the person's text; a prompt shorter than that is not whole.
  if (bodyStart + textLength > rawText.length) return unreadable();

  return {
    text: rawText.slice(bodyStart, bodyStart + textLength),
    source,
    readable: true,
    carriesOutside: listOf(header, "blocks").length > 0 || listOf(header, "attachments").length > 0 || listOf(header, "images").length > 0,
  };
}
