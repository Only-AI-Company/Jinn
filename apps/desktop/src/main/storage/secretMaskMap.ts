import { createHmac, randomBytes } from "node:crypto";

/**
 * In-memory reversible ID-mapped secret masking inspired by Magpie (`yetone/magpie`).
 *
 * Every masked value receives a deterministic per-scope placeholder:
 *   `[REDACTED:<KIND>_<8-char-base32>]`
 *
 * Properties:
 * - Same raw value within a scope -> same placeholder ID (model can correlate references).
 * - Different raw values -> distinct placeholder IDs (never collapsed to a fixed `[REDACTED]`).
 * - Different scopes (threads/sessions) -> independent 32-byte ephemeral HMAC keys, so one
 *   session cannot guess or restore another session's secrets.
 * - Pure RAM only: never persisted to disk, and wiped immediately on vault lock (`clearAll`).
 * - Bracketed `[REDACTED:...]` form matches Jinn's existing `NOT_A_VALUE` idempotency guard and
 *   avoids colliding with Jinn's `{{file:...}}` / `{{record:...}}` / `{{agent}}` syntax or
 *   Mustache/Jinja/YAML code templates.
 */

export type SecretMaskKind = "SECRET" | "TOKEN" | "PRIVATE_KEY" | "HEADER" | "CREDENTIAL" | "VALUE";

export type SecretMasker = (kind: SecretMaskKind, rawValue: string) => string;

/** Matches any ID-mapped placeholder produced by this module. */
export const REDACTED_PLACEHOLDER_PATTERN = /\[REDACTED:(?:SECRET|TOKEN|PRIVATE_KEY|HEADER|CREDENTIAL|VALUE)_[a-z2-7]{8}\]/g;

const PLACEHOLDER_PREFIX = "[REDACTED:";
const MAX_PLACEHOLDER_LENGTH = "[REDACTED:PRIVATE_KEY_aaaaaaaa]".length; // 31 chars
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const MAX_ENTRIES_PER_SCOPE = 2_048;
const MAX_SCOPES = 64;
const MAX_VALUE_DEPTH = 8;

/** Encodes the first 5 bytes (40 bits) of a digest into 8 lowercase RFC 4648 base32 characters. */
function encodeBase32Id(digest: Buffer): string {
  // 5 bytes = 40 bits = 8 base32 characters (exact Magpie ID entropy/length).
  const b0 = digest[0] ?? 0;
  const b1 = digest[1] ?? 0;
  const b2 = digest[2] ?? 0;
  const b3 = digest[3] ?? 0;
  const b4 = digest[4] ?? 0;
  return (
    BASE32_ALPHABET[(b0 >>> 3) & 0x1f]! +
    BASE32_ALPHABET[((b0 << 2) | (b1 >>> 6)) & 0x1f]! +
    BASE32_ALPHABET[(b1 >>> 1) & 0x1f]! +
    BASE32_ALPHABET[((b1 << 4) | (b2 >>> 4)) & 0x1f]! +
    BASE32_ALPHABET[((b2 << 1) | (b3 >>> 7)) & 0x1f]! +
    BASE32_ALPHABET[(b3 >>> 2) & 0x1f]! +
    BASE32_ALPHABET[((b3 << 5) | (b4 >>> 3)) & 0x1f]! +
    BASE32_ALPHABET[b4 & 0x1f]!
  );
}

/** Formats a deterministic ID-mapped placeholder from an ephemeral HMAC key, kind, and raw secret. */
export function formatRedactedPlaceholder(hmacKey: Buffer, kind: SecretMaskKind, rawValue: string): string {
  const digest = createHmac("sha256", hmacKey).update(kind).update("\0").update(rawValue).digest();
  return `[REDACTED:${kind}_${encodeBase32Id(digest)}]`;
}

/**
 * Creates a stateless deterministic ID masker backed by a process-ephemeral random HMAC key.
 * Used when redacting logs/notifications/previews without reversible storage.
 */
export function createEphemeralMasker(key: Buffer = randomBytes(32)): SecretMasker {
  return (kind, rawValue) => formatRedactedPlaceholder(key, kind, rawValue);
}

interface ScopeEntry {
  readonly key: Buffer;
  /** placeholder -> original plaintext (insertion-ordered for bounded FIFO eviction). */
  readonly byPlaceholder: Map<string, string>;
}

/**
 * Streaming text restorer (analogous to Magpie's `redact.Writer`) for chunked SSE `text_delta`
 * streams. Holds back only a potential incomplete `[REDACTED:...` tail across chunk boundaries,
 * restores complete placeholders immediately, and flushes any remaining literal text on `flush()`.
 */
export interface StreamingSecretRestorer {
  push(chunk: string): string;
  flush(): string;
}

/**
 * Returns the length of the longest trailing suffix of `text` that could be the beginning of a
 * valid `[REDACTED:...]` placeholder (so it must be held until the next chunk arrives).
 */
function pendingPlaceholderSuffixLength(text: string): number {
  const start = text.lastIndexOf("[");
  if (start === -1) return 0;
  const tail = text.slice(start);
  if (tail.length >= MAX_PLACEHOLDER_LENGTH) return 0;
  // Already closed — complete (or malformed), no need to buffer.
  if (tail.includes("]") || tail.includes("\n") || tail.includes(" ")) return 0;
  if (tail.length <= PLACEHOLDER_PREFIX.length) {
    return PLACEHOLDER_PREFIX.startsWith(tail) ? tail.length : 0;
  }
  if (!tail.startsWith(PLACEHOLDER_PREFIX)) return 0;
  // Inside `[REDACTED:` — only valid characters for `<KIND>_<base32>` can keep it pending.
  const body = tail.slice(PLACEHOLDER_PREFIX.length);
  return /^[A-Z_a-z2-7]+$/.test(body) ? tail.length : 0;
}

/**
 * Per-scope in-memory reversible mapping table for masked secrets.
 * Strictly RAM-only; callers must invoke `clearAll()` when the credential vault locks.
 */
export class SecretMaskMap {
  private readonly scopes = new Map<string, ScopeEntry>();

  private touchScope(scopeId: string): ScopeEntry {
    const existing = this.scopes.get(scopeId);
    if (existing) {
      // Refresh LRU position.
      this.scopes.delete(scopeId);
      this.scopes.set(scopeId, existing);
      return existing;
    }
    if (this.scopes.size >= MAX_SCOPES) {
      const oldestKey = this.scopes.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = this.scopes.get(oldestKey);
        evicted?.key.fill(0);
        evicted?.byPlaceholder.clear();
        this.scopes.delete(oldestKey);
      }
    }
    const created: ScopeEntry = {
      key: randomBytes(32),
      byPlaceholder: new Map<string, string>(),
    };
    this.scopes.set(scopeId, created);
    return created;
  }

  /** Masks `rawValue` under `scopeId`, recording `placeholder -> rawValue` in RAM. */
  mask(scopeId: string, kind: SecretMaskKind, rawValue: string): string {
    if (!rawValue) return rawValue;
    const scope = this.touchScope(scopeId);
    const placeholder = formatRedactedPlaceholder(scope.key, kind, rawValue);
    if (!scope.byPlaceholder.has(placeholder)) {
      if (scope.byPlaceholder.size >= MAX_ENTRIES_PER_SCOPE) {
        const oldest = scope.byPlaceholder.keys().next().value;
        if (oldest !== undefined) scope.byPlaceholder.delete(oldest);
      }
      scope.byPlaceholder.set(placeholder, rawValue);
    }
    return placeholder;
  }

  /** Returns a `SecretMasker` bound to `scopeId`. */
  maskerFor(scopeId: string): SecretMasker {
    return (kind, rawValue) => this.mask(scopeId, kind, rawValue);
  }

  /** Returns true if `scopeId` currently has any recorded placeholders. */
  hasScope(scopeId: string): boolean {
    const scope = this.scopes.get(scopeId);
    return scope !== undefined && scope.byPlaceholder.size > 0;
  }

  /**
   * Re-masks any raw values previously recorded in `scopeId` back to their exact placeholders,
   * never altering existing `[REDACTED:...]` placeholders. Closes the round-trip echo loophole
   * (e.g. a secret initially matched by `password=…` and later echoed bare without the key name).
   */
  reMaskKnownValues(scopeId: string, text: string): string {
    if (!text) return text;
    const scope = this.scopes.get(scopeId);
    if (!scope || scope.byPlaceholder.size === 0) return text;
    const entries = Array.from(scope.byPlaceholder.entries()).sort((a, b) => b[1].length - a[1].length);
    const applyToSegment = (segment: string): string => {
      let out = segment;
      for (const [placeholder, rawValue] of entries) {
        if (rawValue.length < 4 || !out.includes(rawValue)) continue;
        if (rawValue.length < 6 && /^[a-zA-Z]+$/.test(rawValue)) {
          const escaped = rawValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "g"), placeholder);
        } else {
          out = out.split(rawValue).join(placeholder);
        }
      }
      return out;
    };
    if (!text.includes(PLACEHOLDER_PREFIX)) return applyToSegment(text);
    let result = "";
    let lastIndex = 0;
    REDACTED_PLACEHOLDER_PATTERN.lastIndex = 0;
    for (let m = REDACTED_PLACEHOLDER_PATTERN.exec(text); m !== null; m = REDACTED_PLACEHOLDER_PATTERN.exec(text)) {
      if (m.index > lastIndex) result += applyToSegment(text.slice(lastIndex, m.index));
      result += m[0];
      lastIndex = m.index + m[0].length;
    }
    if (lastIndex < text.length) result += applyToSegment(text.slice(lastIndex));
    return result;
  }

  /** Restores all known placeholders belonging to `scopeId` within `text`. Unknown IDs stay intact. */
  restoreText(scopeId: string, text: string): string {
    if (!text || !text.includes(PLACEHOLDER_PREFIX)) return text;
    const scope = this.scopes.get(scopeId);
    if (!scope || scope.byPlaceholder.size === 0) return text;
    return text.replace(REDACTED_PLACEHOLDER_PATTERN, (match) => scope.byPlaceholder.get(match) ?? match);
  }

  /** Recursively restores known placeholders in strings inside an arbitrary JSON-like value (depth <= 8). */
  restoreValue<T>(scopeId: string, value: T): { readonly value: T; readonly restored: boolean } {
    const scope = this.scopes.get(scopeId);
    if (!scope || scope.byPlaceholder.size === 0) return { value, restored: false };
    let restored = false;
    const walk = (node: unknown, depth: number): unknown => {
      if (depth > MAX_VALUE_DEPTH || node === null || node === undefined) return node;
      if (typeof node === "string") {
        const out = this.restoreText(scopeId, node);
        if (out !== node) restored = true;
        return out;
      }
      if (Array.isArray(node)) {
        let changed = false;
        const next = node.map((item) => {
          const out = walk(item, depth + 1);
          if (out !== item) changed = true;
          return out;
        });
        return changed ? next : node;
      }
      if (typeof node === "object") {
        let changed = false;
        const outObj: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const nextV = walk(v, depth + 1);
          if (nextV !== v) changed = true;
          outObj[k] = nextV;
        }
        return changed ? outObj : node;
      }
      return node;
    };
    const nextValue = walk(value, 0) as T;
    return { value: nextValue, restored };
  }

  /** Creates a stateful streaming restorer for chunked UI text delivery under `scopeId`. */
  createStreamingRestorer(scopeId: string): StreamingSecretRestorer {
    let buffer = "";
    return {
      push: (chunk: string): string => {
        if (!chunk) return "";
        const combined = buffer + chunk;
        const hold = pendingPlaceholderSuffixLength(combined);
        const ready = hold > 0 ? combined.slice(0, combined.length - hold) : combined;
        buffer = hold > 0 ? combined.slice(combined.length - hold) : "";
        return ready ? this.restoreText(scopeId, ready) : "";
      },
      flush: (): string => {
        if (!buffer) return "";
        const tail = buffer;
        buffer = "";
        return this.restoreText(scopeId, tail);
      },
    };
  }

  /** Drops one scope's key and mappings from RAM. */
  clearScope(scopeId: string): void {
    const entry = this.scopes.get(scopeId);
    if (!entry) return;
    entry.key.fill(0);
    entry.byPlaceholder.clear();
    this.scopes.delete(scopeId);
  }

  /** Immediately wipes all HMAC keys and plaintext mappings from RAM (e.g. on vault lock). */
  clearAll(): void {
    for (const entry of this.scopes.values()) {
      entry.key.fill(0);
      entry.byPlaceholder.clear();
    }
    this.scopes.clear();
  }
}
