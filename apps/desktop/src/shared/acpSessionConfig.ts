/**
 * What one ACP agent offers on a session, as the wire sees it: the shape the renderer reads
 * through `partners.probeSessionConfig`, identical to what the protocol's `configOptions`
 * carried. Main-side definitions re-export these; the wire contract lives here.
 */

import type { SessionConfigOption } from "@agentclientprotocol/sdk";

/**
 * The shape both the protocol's raw `configOptions` and the probe's summaries share — enough to
 * pick the model or mode option with, wherever they are read.
 */
export interface AcpOptionRef {
  readonly name: string;
  readonly category?: string | null;
  readonly type: string;
}

// The protocol's raw options satisfy the picker's structural input — held here as a compile-time check.
type ProtocolOptionIsPickerInput = SessionConfigOption extends AcpOptionRef ? true : never;
const protocolOptionCheck: ProtocolOptionIsPickerInput = true;
void protocolOptionCheck;

/**
 * The one session configuration option a model choice belongs to — shared by the host that sets
 * it and the settings page that lists it, so the picker never offers what the host would not set.
 * The category is the standard's own hint but not required by it. The name fallback matches a
 * whole word ("Model" is a model, "Modes" is a mode) and never an option already categorized
 * `model_config`; a select option with NO category whose name merely contains "model" is still
 * taken as the model option — the best available reading when the agent omits the category.
 */
export function findModelOption<T extends AcpOptionRef>(options: readonly T[]): T | null {
  const selects = options.filter((option) => option.type === "select");
  return (
    selects.find((option) => option.category === "model") ??
    selects.find((option) => option.category !== "model_config" && /\bmodels?\b/i.test(option.name)) ??
    null
  );
}

/** The session-mode option, by the same rule for modes (plural names included). */
export function findModeOption<T extends AcpOptionRef>(options: readonly T[]): T | null {
  const selects = options.filter((option) => option.type === "select");
  return (
    selects.find((option) => option.category === "mode") ??
    selects.find((option) => option.category !== "mode_config" && /\bmodes?\b/i.test(option.name)) ??
    null
  );
}

/** Reasoning / thinking / effort option advertised in ACP session `configOptions`. */
export function findReasoningOption<T extends AcpOptionRef>(options: readonly T[]): T | null {
  const selects = options.filter((option) => option.type === "select");
  return (
    selects.find((option) => option.category === "thought_level" || option.category === "reasoning") ??
    selects.find((option) => /\b(reasoning|effort|thinking|thought)\b/i.test(option.name)) ??
    null
  );
}

/** What the agent said of itself in the handshake. */
export interface AcpAgentFacts {
  readonly name: string | null;
  readonly version: string | null;
  /** The agent can restore a stored session (`session/load`). */
  readonly loadSession: boolean;
  /** The agent supports `session/resume`. */
  readonly resume: boolean;
  /** The agent accepts a client `systemPrompt` on session lifecycle requests. */
  readonly systemPrompt: boolean;
}

/** One choice of a session configuration option, as the agent advertised it. */
export interface AcpConfigChoice {
  readonly value: string;
  readonly name: string;
  readonly description: string | null;
  readonly current: boolean;
}

/** One session configuration option — a model picker, a mode, a toggle — with its choices. */
export interface AcpConfigOptionSummary {
  readonly id: string;
  readonly name: string;
  readonly category: string | null;
  readonly type: "select" | "boolean";
  /** The current choice's name, resolved; raw value when the agent offered no matching choice. */
  readonly current: string | null;
  readonly choices: readonly AcpConfigChoice[];
}

/** A session mode from the legacy `modes` state, for agents that predate config-options modes. */
export interface AcpModeInfo {
  readonly id: string;
  readonly name: string;
  readonly current: boolean;
}

/** The answer to one probe: the agent's facts and every configuration option it advertises. */
export interface AcpAgentProbe {
  readonly agent: AcpAgentFacts | null;
  readonly options: readonly AcpConfigOptionSummary[];
  /** The agent's legacy mode state, present only when it speaks the older `modes` shape. */
  readonly modes?: readonly AcpModeInfo[];
}

/**
 * A stored probe answer with when it was read: what the main process persists in
 * `~/.jinn/partners/acp-probe-cache.json` and the renderer gets through
 * `partners.getCachedSessionConfig`. Agent facts and options only — never a credential.
 */
export interface AcpProbeCacheSnapshot {
  readonly probe: AcpAgentProbe;
  readonly probedAt: string;
  /** True when captured from a real session instead of a dedicated probe. */
  readonly autoCaptured?: boolean;
}
