import type { AppNotice } from "@shared/ipc";

/**
 * What the host has to tell the person between conversations — a configuration file it could not
 * read, a migration that did not finish — as a card in the app rather than a dialog in front of
 * everything. Nothing waits on it: the app keeps running and the card can be dismissed.
 *
 * Sent before the page can hear would be lost, so what is posted first is kept until the page
 * says it is listening.
 */
export class AppNoticeBoard {
  private readonly waiting: AppNotice[] = [];
  private listening = false;
  private nextId = 1;

  constructor(private readonly deliver: (notice: AppNotice) => void) {}

  post(notice: Omit<AppNotice, "id">): void {
    const full: AppNotice = { ...notice, id: `notice-${this.nextId++}` };
    if (this.listening) this.deliver(full);
    else this.waiting.push(full);
  }

  /** The window is gone: nothing is sent until a new page is up and listening again. */
  markPageGone(): void {
    this.listening = false;
  }

  /** The page is up and listening: what was kept for it goes out now. */
  markPageListening(): void {
    this.listening = true;
    const held = this.waiting.splice(0, this.waiting.length);
    for (const notice of held) this.deliver(notice);
  }
}
