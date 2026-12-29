/**
 * What the app holds that pages show, by name. A write to one of these is told here by whoever made
 * it — its service, the scheduler after a run — and the page on screen then reads it anew, whatever
 * made the change: the person in the page, the person in the settings, the model in a run.
 */
import type { Domain } from "@shared/ipc";

export type { Domain };

export type DomainListener = (domain: Domain) => void;

export class DomainChanges {
  private readonly listeners = new Set<DomainListener>();

  onChanged(listener: DomainListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(domain: Domain): void {
    for (const listener of this.listeners) {
      try {
        listener(domain);
      } catch (error) {
        // A listener that fails must not keep the others from hearing of the change.
        console.warn(`[Jinn Domain] a listener failed on change to ${domain}: ${String(error)}`);
      }
    }
  }
}
