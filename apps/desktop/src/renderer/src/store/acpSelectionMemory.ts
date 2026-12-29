import type { ModelSelection } from "@shared/domain";

/**
 * Remembers ACP direct-chat model & session-mode picks across turns, new threads, and reloads.
 * View preference only — persisted in renderer localStorage.
 */
const STORAGE_KEY = "jinn.acpSelectionMemory.v1";

export interface AcpSelectionEntry {
  readonly modelId?: string;
  readonly mode?: string;
}

export interface AcpSelectionMemory {
  readonly byThread: Readonly<Record<string, AcpSelectionEntry>>;
  readonly byPartner: Readonly<Record<string, AcpSelectionEntry>>;
}

function emptyMemory(): AcpSelectionMemory {
  return { byThread: {}, byPartner: {} };
}

function sanitizeRecord(raw: unknown): Record<string, AcpSelectionEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, AcpSelectionEntry> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const item = value as Record<string, unknown>;
    const modelId = typeof item.modelId === "string" && item.modelId.trim() ? item.modelId.trim() : undefined;
    const mode = typeof item.mode === "string" && item.mode.trim() ? item.mode.trim() : undefined;
    if (modelId || mode) {
      result[key] = { ...(modelId ? { modelId } : {}), ...(mode ? { mode } : {}) };
    }
  }
  return result;
}

export function readAcpSelectionMemory(): AcpSelectionMemory {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyMemory();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      byThread: sanitizeRecord(parsed.byThread),
      byPartner: sanitizeRecord(parsed.byPartner),
    };
  } catch {
    return emptyMemory();
  }
}

function writeAcpSelectionMemory(memory: AcpSelectionMemory): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(memory));
  } catch {
    // Storage unavailable: keep in-memory picks intact for the current session.
  }
}

export function hydrateAcpModelPicksByThread(memory: AcpSelectionMemory): Readonly<Record<string, ModelSelection | undefined>> {
  const out: Record<string, ModelSelection> = {};
  for (const [threadId, entry] of Object.entries(memory.byThread)) {
    if (entry.modelId) out[threadId] = { provider: "acp", modelId: entry.modelId };
  }
  return out;
}

export function hydrateAcpModeOverridesByThread(memory: AcpSelectionMemory): Readonly<Record<string, string | undefined>> {
  const out: Record<string, string> = {};
  for (const [threadId, entry] of Object.entries(memory.byThread)) {
    if (entry.mode) out[threadId] = entry.mode;
  }
  return out;
}

export function hydrateAcpModelPicksByPartner(memory: AcpSelectionMemory): Readonly<Record<string, string | undefined>> {
  const out: Record<string, string> = {};
  for (const [partnerId, entry] of Object.entries(memory.byPartner)) {
    if (entry.modelId) out[partnerId] = entry.modelId;
  }
  return out;
}

export function hydrateAcpModePicksByPartner(memory: AcpSelectionMemory): Readonly<Record<string, string | undefined>> {
  const out: Record<string, string> = {};
  for (const [partnerId, entry] of Object.entries(memory.byPartner)) {
    if (entry.mode) out[partnerId] = entry.mode;
  }
  return out;
}

function patchEntry(
  record: Readonly<Record<string, AcpSelectionEntry>>,
  key: string,
  patch: { readonly modelId?: string | null; readonly mode?: string | null },
): Record<string, AcpSelectionEntry> {
  const next = { ...record };
  const prev = next[key] ?? {};
  const modelId = patch.modelId === undefined ? prev.modelId : patch.modelId?.trim() || undefined;
  const mode = patch.mode === undefined ? prev.mode : patch.mode?.trim() || undefined;
  if (!modelId && !mode) {
    delete next[key];
  } else {
    next[key] = { ...(modelId ? { modelId } : {}), ...(mode ? { mode } : {}) };
  }
  return next;
}

export function rememberAcpModel(threadId: string, partnerId: string | undefined, modelId: string): void {
  const memory = readAcpSelectionMemory();
  const byThread = patchEntry(memory.byThread, threadId, { modelId });
  const byPartner = partnerId ? patchEntry(memory.byPartner, partnerId, { modelId }) : memory.byPartner;
  writeAcpSelectionMemory({ byThread, byPartner });
}

export function rememberAcpMode(threadId: string, partnerId: string | undefined, mode: string | null): void {
  const memory = readAcpSelectionMemory();
  const byThread = patchEntry(memory.byThread, threadId, { mode });
  const byPartner = partnerId ? patchEntry(memory.byPartner, partnerId, { mode }) : memory.byPartner;
  writeAcpSelectionMemory({ byThread, byPartner });
}

export function forgetAcpThread(threadId: string): void {
  const memory = readAcpSelectionMemory();
  if (!(threadId in memory.byThread)) return;
  const byThread = { ...memory.byThread };
  delete byThread[threadId];
  writeAcpSelectionMemory({ byThread, byPartner: memory.byPartner });
}
