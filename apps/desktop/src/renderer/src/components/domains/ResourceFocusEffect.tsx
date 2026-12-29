import { useEffect, type ReactElement } from "react";
import { useAppStore } from "@/store/useAppStore";

const HIGHLIGHT = ["ring-2", "ring-primary/40"];
const RETRY_MS = 150;
const MAX_TRIES = 24;
/** How long the destination is pointed out, and kept where the person looks for it. */
const HOLD_MS = 1_600;
const KEEP_EVERY_MS = 200;

/** What the previous request left running; a new request ends it first. */
let previous: (() => void) | null = null;

/** The whole element inside the window. */
const fullyShown = (element: HTMLElement): boolean => {
  const box = element.getBoundingClientRect();
  return box.top >= 0 && box.bottom <= window.innerHeight;
};

/**
 * After a reference click, the destination page may still be reading its list. This finds the row
 * marked with `data-resource-ref` once it exists, scrolls to it and briefly highlights it, then
 * forgets the request. A target that never appears is dropped without an error: the page itself is
 * still the destination.
 *
 * The scroll is immediate, and is repeated while the row is not wholly in view. Until 2026-12-19 it
 * was one smooth scroll: a list that was still loading changed the layout under it and cancelled
 * it, so「查看所属扩展」left the extension's card 300 px below the window with its highlight on —
 * and the highlight never came off, because the request being cleared ran this effect's cleanup.
 */
export function ResourceFocusEffect(): ReactElement | null {
  const focus = useAppStore((state) => state.resourceFocus);
  const page = useAppStore((state) => state.page);
  const settingsTab = useAppStore((state) => state.settingsTab);
  const clearResourceFocus = useAppStore((state) => state.clearResourceFocus);

  useEffect(() => {
    if (!focus) return;
    previous?.();
    previous = null;
    let tries = 0;

    const find = (): HTMLElement | undefined =>
      Array.from(document.querySelectorAll<HTMLElement>("[data-resource-ref]")).find(
        (element) => element.dataset.resourceRef === focus.ref,
      );

    const settle = (element: HTMLElement): void => {
      const bring = (): void => {
        // Only while it is out of view: once it is there the person's own scrolling is left alone.
        if (!fullyShown(element)) element.scrollIntoView({ block: "center" });
      };
      bring();
      element.classList.add(...HIGHLIGHT);
      const keeper = window.setInterval(bring, KEEP_EVERY_MS);
      const done = window.setTimeout(() => {
        window.clearInterval(keeper);
        element.classList.remove(...HIGHLIGHT);
        previous = null;
      }, HOLD_MS);
      previous = () => {
        window.clearInterval(keeper);
        window.clearTimeout(done);
        element.classList.remove(...HIGHLIGHT);
      };
    };

    const tick = (): void => {
      const element = find();
      if (element) {
        settle(element);
        clearResourceFocus();
        return;
      }
      tries += 1;
      if (tries >= MAX_TRIES) {
        clearResourceFocus();
        return;
      }
      window.setTimeout(tick, RETRY_MS);
    };

    tick();
  }, [focus, page, settingsTab, clearResourceFocus]);

  return null;
}
