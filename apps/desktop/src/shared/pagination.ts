/** Stable keyset pagination result shared by domain lists. `total` counts every row matching the filter. */
export interface CursorPage<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

export interface PageRequest {
  /** Bounded by each domain: default 50, maximum 200. */
  readonly limit?: number;
  readonly cursor?: string | null;
}

export function pageLimit(raw: number | undefined, fallback = 50, max = 200): number {
  const value = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.max(1, Math.min(max, value));
}

export function encodeCursor(value: Readonly<Record<string, string | number | null>>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function decodeCursor<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/gu, "+").replace(/_/gu, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}
