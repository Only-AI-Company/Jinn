/** How much of a tool's input schema is sent to the renderer; larger schemas are reported, never faked. */
export const MAX_TOOL_SCHEMA_CHARS = 32_768;

export interface ProjectedToolSchema {
  readonly schema?: Readonly<Record<string, unknown>>;
  readonly truncated: boolean;
}

/** Projects a registered Pi/MCP input schema into plain JSON data, bounded in size. */
export function projectToolInputSchema(raw: unknown): ProjectedToolSchema {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return { truncated: false };
  }
  try {
    const encoded = JSON.stringify(raw);
    if (!encoded) return { truncated: false };
    if (encoded.length > MAX_TOOL_SCHEMA_CHARS) return { truncated: true };
    const parsed = JSON.parse(encoded) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { truncated: false };
    }
    return { schema: parsed as Readonly<Record<string, unknown>>, truncated: false };
  } catch {
    return { truncated: false };
  }
}

/** A namespace may be a plain string or a namespace record; only its display name is kept. */
export function projectToolNamespace(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
  }
  return undefined;
}

/** Copies only the declared boolean annotation hints; unknown fields are dropped. */
export function projectToolAnnotations(raw: unknown): {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
} | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const out: Record<string, boolean> = {};
  for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    if (typeof record[key] === "boolean") out[key] = record[key] as boolean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
