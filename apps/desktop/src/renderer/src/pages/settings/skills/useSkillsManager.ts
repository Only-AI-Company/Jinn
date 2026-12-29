import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { getJinnApi } from "@/lib/bridge";
import { useAgentName } from "@/lib/useAgentName";
import type { SkillDiagnosticView } from "@shared/skills";
import type { GlobalSkillsSetting, SkillEntry } from "./types";

/** How the reading of the two listings stands. */
export interface SkillsReadState {
  /** A reading the person is waiting on is on its way: the first one, or a retry. */
  readonly loading: boolean;
  /** The listings were read, or a page that read them handed them over. False until the first time. */
  readonly loaded: boolean;
  /** Why the last reading failed, for as long as that failure stands. Null when nothing is wrong. */
  readonly error: string | null;
}

export interface SkillsManager {
  readonly skills: readonly SkillEntry[];
  /** Pi loader diagnostics, including malformed skills that could not be listed. */
  readonly diagnostics: readonly SkillDiagnosticView[];
  readonly globalSkills: GlobalSkillsSetting;
  readonly globalSkillsBusy: boolean;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  /**
   * Adopts a fresh listing (after create/edit/delete or a background reload). A listing that arrives
   * is a reading that succeeded: it ends the waiting and clears whatever error stood.
   */
  readonly adoptSkills: (next: readonly SkillEntry[]) => void;
  readonly adoptDiagnostics: (next: readonly SkillDiagnosticView[]) => void;
  readonly adoptGlobalSkills: (next: GlobalSkillsSetting) => void;
  /**
   * Reads the listings again. Quiet — the page follows a change made elsewhere — leaves what is on
   * screen as it is while reading; otherwise the reading is one the person is waiting on, and it
   * shows as reading rather than as empty. A reading that fails keeps the listings it found.
   */
  readonly refresh: (quiet?: boolean) => Promise<void>;
  /**
   * The person's own switch for offering skills of other tools. Holds from their next message on.
   * The only writer of this setting, so the memory page and a future settings page cannot diverge.
   */
  readonly setGlobalSkillsEnabled: (enabled: boolean) => Promise<void>;
}

const DEFAULT_GLOBAL: GlobalSkillsSetting = { enabled: false, available: 0 };
/** Before the first reading answers: on its way, nothing read yet, nothing wrong. */
const FIRST_READING: SkillsReadState = { loading: true, loaded: false, error: null };
/** Once a reading answered: nothing on its way, the listings are there, nothing wrong. */
const READ: SkillsReadState = { loading: false, loaded: true, error: null };
/**
 * The switch these notices are for sits at the foot of the skills page, on the right. A notice in
 * the bottom corner would open on top of it — just when it may be flipped back — so it opens
 * beside it instead.
 */
const SWITCH_NOTICE: { readonly position: "bottom-center" } = { position: "bottom-center" };

/**
 * Rollout batch 06a: the skill state and operations SkillsTab needs, lifted out of the memory page
 * so a second host (the settings skills page) can mount the same component against the same facts.
 * Pure state + IPC reads/writes; no dialog or layout lives here.
 *
 * It starts out as reading, so a host never has to guess whether an empty list means "nothing there":
 * the list is the answer only once `loaded` says a reading gave it.
 */
export function useSkillsManager(): SkillsManager {
  const [skills, setSkills] = useState<readonly SkillEntry[]>([]);
  const [diagnostics, setDiagnostics] = useState<readonly SkillDiagnosticView[]>([]);
  const [globalSkills, setGlobalSkills] = useState<GlobalSkillsSetting>(DEFAULT_GLOBAL);
  const [read, setRead] = useState<SkillsReadState>(FIRST_READING);
  const [globalSkillsBusy, setGlobalSkillsBusy] = useState(false);
  const agentName = useAgentName();
  /** Counts the readings: one that was overtaken by a newer one must not put its older answer back. */
  const readings = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (quiet = false): Promise<void> => {
    const api = getJinnApi();
    const seq = ++readings.current;
    // Only the latest reading, come back while the page is still open, changes anything.
    const current = (): boolean => mounted.current && seq === readings.current;
    if (!api) {
      // Nothing to read from is a reading that failed and says so — not one that never ends.
      if (current()) setRead((previous) => ({ loading: false, loaded: previous.loaded, error: "应用接口不可用" }));
      return;
    }
    if (!quiet) setRead((previous) => ({ ...previous, loading: true }));
    try {
      const [nextSkills, nextGlobal, nextDiagnostics] = await Promise.all([
        api.memory.listSkills(),
        api.memory.globalSkills(),
        typeof api.memory.listSkillDiagnostics === "function"
          ? api.memory.listSkillDiagnostics()
          : Promise.resolve([] as readonly SkillDiagnosticView[]),
      ]);
      if (!current()) return;
      setSkills(nextSkills);
      setDiagnostics(nextDiagnostics);
      setGlobalSkills(nextGlobal);
      setRead(READ);
    } catch (err) {
      if (!current()) return;
      // The listings found earlier stay on screen, and whether one was ever read is not rewritten.
      setRead((previous) => ({ loading: false, loaded: previous.loaded, error: err instanceof Error ? err.message : String(err) }));
    }
  }, []);

  // A listing handed over is newer than any reading that began before it — it is what the app just
  // saved, or what a page just read — so such a reading must not put its older answer back.
  const adoptSkills = useCallback(
    (next: readonly SkillEntry[]): void => {
      readings.current += 1;
      setSkills(next);
      setRead(READ);
    },
    [],
  );

  const adoptDiagnostics = useCallback((next: readonly SkillDiagnosticView[]): void => {
    setDiagnostics(next);
  }, []);

  const adoptGlobalSkills = useCallback((next: GlobalSkillsSetting): void => {
    setGlobalSkills(next);
    setRead(READ);
  }, []);

  const setGlobalSkillsEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      const api = getJinnApi();
      if (!api) return;
      setGlobalSkillsBusy(true);
      try {
        const next = await api.memory.setGlobalSkills(enabled);
        adoptSkills(next.skills);
        adoptGlobalSkills({ enabled: next.enabled, available: next.available });
        toast.success(
          enabled
            ? `已把其他工具的技能提供给 ${agentName}，从你的下一条消息起生效。`
            : `已停止把其他工具的技能提供给 ${agentName}。`,
          SWITCH_NOTICE,
        );
      } catch (err) {
        toast.error(
          err instanceof Error
            ? `${err.message}。设置没有保存，${agentName} 看到的技能和之前一样；可以重试。`
            : `没能保存这个设置。${agentName} 看到的技能和之前一样；可以重试。`,
          SWITCH_NOTICE,
        );
      } finally {
        setGlobalSkillsBusy(false);
      }
    },
    [agentName, adoptSkills, adoptGlobalSkills],
  );

  return {
    skills,
    diagnostics,
    globalSkills,
    globalSkillsBusy,
    loading: read.loading,
    loaded: read.loaded,
    error: read.error,
    adoptSkills,
    adoptDiagnostics,
    adoptGlobalSkills,
    refresh,
    setGlobalSkillsEnabled,
  };
}
