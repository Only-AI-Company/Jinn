import { useCallback, useEffect, useMemo, useState } from "react";
import { getJinnApi } from "@/lib/bridge";
import { useAppStore } from "@/store/useAppStore";
import { detectComposerTrigger, type ActiveTriggerMatch, type ComposerTriggerItem } from "./ComposerTriggerMenu";
import { buildComposerTriggerItems } from "./composerTriggerItems";

export interface ComposerTriggers {
  readonly match: ActiveTriggerMatch | null;
  readonly index: number;
  readonly items: readonly ComposerTriggerItem[];
  /** Called on every draft change; opens, narrows or closes the trigger menu. */
  detect(text: string, caretIndex: number): void;
  close(): void;
  hover(index: number): void;
  move(delta: 1 | -1): void;
}

/**
 * State and candidates for the composer's `@伙伴` / `/技能` / `#目标·笔记·收件箱` triggers.
 * The reference lists (skills, goals, notes, unread inbox) are refreshed per thread.
 */
export function useComposerTriggers(input: {
  readonly activeThreadId: string | null;
  readonly partnerId: string | undefined;
}): ComposerTriggers {
  const partners = useAppStore((s) => s.partners);
  const browserProfiles = useAppStore((s) => s.browserProfiles);
  const lightApps = useAppStore((s) => s.lightApps);
  const refreshLightApps = useAppStore((s) => s.refreshLightApps);
  const setDraft = useAppStore((s) => s.setDraft);
  const createNewThread = useAppStore((s) => s.createNewThread);
  const [match, setMatch] = useState<ActiveTriggerMatch | null>(null);
  const [index, setIndex] = useState(0);
  const [skills, setSkills] = useState<readonly { readonly name: string; readonly description: string }[]>([]);
  const [goals, setGoals] = useState<readonly { readonly id: string; readonly title: string; readonly stage: string }[]>([]);
  const [notes, setNotes] = useState<readonly { readonly topic: string; readonly preview: string }[]>([]);
  const [unreadInbox, setUnreadInbox] = useState<readonly { readonly id: string; readonly title: string }[]>([]);

  useEffect(() => {
    const api = getJinnApi();
    if (!api) return;
    if (useAppStore.getState().lightApps.length === 0) {
      void refreshLightApps(true);
    }
    void Promise.all([
      api.memory.listSkills().catch(() => []),
      api.goals.listGoals().catch(() => []),
      api.memory.listTopicNotes().catch(() => []),
      api.inbox.list("unread").catch(() => []),
    ]).then(([skillList, goalList, noteList, unread]) => {
      setSkills(skillList);
      setGoals(goalList.filter((g) => g.status === "active"));
      setNotes(noteList);
      setUnreadInbox(unread.slice(0, 10));
    });
  }, [input.activeThreadId, refreshLightApps]);

  useEffect(() => {
    setMatch(null);
  }, [input.activeThreadId]);

  // `/new` leaves the current draft empty and opens a fresh thread with the same partner.
  const startNewThread = useCallback((): void => {
    const threadId = input.activeThreadId;
    if (threadId) setDraft(threadId, "");
    void createNewThread({ partnerId: input.partnerId ?? "boss" });
  }, [input.activeThreadId, input.partnerId, setDraft, createNewThread]);

  const items = useMemo(
    () =>
      match
        ? buildComposerTriggerItems(match, {
            partners,
            browserProfiles,
            skills,
            goals,
            notes,
            unreadInbox,
            lightApps,
            startNewThread,
          })
        : [],
    [match, partners, browserProfiles, skills, goals, notes, unreadInbox, lightApps, startNewThread],
  );

  return {
    match,
    index,
    items,
    detect: (text, caretIndex) => {
      setMatch(detectComposerTrigger(text, caretIndex));
      setIndex(0);
    },
    close: () => setMatch(null),
    hover: (next) => setIndex(next),
    move: (delta) => setIndex((current) => (items.length === 0 ? 0 : (current + delta + items.length) % items.length)),
  };
}
