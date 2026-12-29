import { useCallback, useEffect, useRef, useState } from "react";
import type { MemoryEntry } from "@shared/hostBridge";
import { getJinnApi } from "@/lib/bridge";

/** What one reading of the entries in force found. */
export interface EntriesRead {
  /** Counts the readings: a reference that arrived before a reading waits for that reading. */
  readonly seq: number;
  readonly ok: boolean;
  readonly entries: readonly MemoryEntry[];
}

/** What a `memory:` reference resolved to, once a reading newer than the click had answered. */
export interface MemoryEntryFocus {
  readonly entryId: string;
  /** False when the entry is no longer in force — retracted or archived since the reference was made. */
  readonly found: boolean;
}

export interface ActiveMemoryEntries {
  /** Null until the first reading answered. A failed reading keeps the entries it had and says so. */
  readonly read: EntriesRead | null;
  /** Reads again; returns the number of that reading. */
  readonly reload: () => number;
  /** What the last reference click resolved to. The list clears it once it has acted on it. */
  readonly focus: MemoryEntryFocus | null;
  /** A reference to an entry reached the memory tab: bring that entry up, or say it is gone. */
  readonly requestFocus: (entryId: string) => void;
  readonly clearFocus: () => void;
}

const NO_ENTRIES: readonly MemoryEntry[] = [];

/**
 * The entries in force, for the structured list above the raw file editor (rollout slice 2).
 *
 * Read on its own: when this reading fails, the editor, the candidates and the versions below it
 * keep working. `requestFocus` never trusts the list on screen — the entry may have been written a
 * moment ago — it reads again and waits for a reading that began after the click, so a slower,
 * older reading cannot make an entry that exists look gone.
 */
export function useActiveMemoryEntries(): ActiveMemoryEntries {
  const [read, setRead] = useState<EntriesRead | null>(null);
  const [focus, setFocus] = useState<MemoryEntryFocus | null>(null);
  const readings = useRef(0);
  const mounted = useRef(true);
  const waiting = useRef<{ readonly entryId: string; readonly afterReading: number } | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback((): number => {
    const seq = ++readings.current;
    const api = getJinnApi();
    const settle = (ok: boolean, entries?: readonly MemoryEntry[]): void => {
      if (!mounted.current) return;
      setRead((previous) => {
        // A reading that was overtaken by a newer one must not put its older list back.
        if (previous && previous.seq > seq) return previous;
        return { seq, ok, entries: ok ? (entries ?? NO_ENTRIES) : (previous?.entries ?? NO_ENTRIES) };
      });
    };
    if (!api) {
      settle(true, NO_ENTRIES);
      return seq;
    }
    void api.memory.activeEntries().then(
      (entries) => settle(true, entries),
      // The list says so itself and offers a retry; nothing else on the page depends on this reading.
      () => settle(false),
    );
    return seq;
  }, []);

  const requestFocus = useCallback(
    (entryId: string): void => {
      waiting.current = { entryId, afterReading: reload() };
    },
    [reload],
  );

  // Once a reading that began after the reference click has answered, say what became of the entry.
  useEffect(() => {
    const pending = waiting.current;
    if (!pending || !read?.ok || read.seq < pending.afterReading) return;
    waiting.current = null;
    setFocus({
      entryId: pending.entryId,
      found: read.entries.some((entry) => entry.id === pending.entryId),
    });
  }, [read]);

  const clearFocus = useCallback((): void => setFocus(null), []);

  return { read, reload, focus, requestFocus, clearFocus };
}
