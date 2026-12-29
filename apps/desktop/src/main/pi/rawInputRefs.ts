import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { decodePromptEnvelope, messageRefText } from "./envelope";

/**
 * A message the person typed is raw input, and the only copy of it is the session file. For the
 * model to have it copied instead of retyped it must be able to name it. A wrapped message carries
 * its address in its own header; a plain typed message is left untouched on the wire, so its
 * address is handed over separately, as one line right after it that nothing displays.
 */

export const RAW_INPUT_ENTRY = "jinn_raw_input";

/** The tools that can do something with the address; a session with neither is told nothing. */
export const RAW_INPUT_CONSUMERS = ["knowledge_import", "thread_inspect"] as const;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Local wall-clock time to the minute, with its offset: readable and unambiguous across zones. */
export function localMinuteIso(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetMinutes);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

/**
 * The address of the message a run starts with, or null when the message already carries one or
 * says nothing. Computed from the text itself, so it is known before the engine writes the entry.
 */
export function rawInputRefNote(threadId: string, prompt: string, now: () => Date = () => new Date()): string | null {
  const decoded = decodePromptEnvelope(prompt);
  if (decoded.isEnvelope || !decoded.text) return null;
  return `[原始输入引用] 上面这条消息：{{${messageRefText(threadId, decoded.text)}}}（发送于 ${localMinuteIso(now())}，${decoded.text.length} 字符）`;
}

export function createRawInputRefsExtension(threadId: string, isAllowed: (name: string) => boolean): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      if (event.messageType !== "user" || event.prompt.trim() === "") return undefined;
      if (!RAW_INPUT_CONSUMERS.some((tool) => isAllowed(tool))) return undefined;
      const text = rawInputRefNote(threadId, event.prompt);
      if (text === null) return undefined;
      return { message: { customType: RAW_INPUT_ENTRY, content: [{ type: "text", text }], display: false } };
    });
  };
}
