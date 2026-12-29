/** Serialize resource lifecycle operations by identity. Stop cancels pending starts,
 * not unrelated resources. Adapters still own their process handles, status and safety. */
export class LifecycleQueue<T> {
  private readonly tails = new Map<string, Promise<T>>();
  private readonly starts = new Map<string, Set<AbortController>>();
  private closed = false;

  get isClosed(): boolean { return this.closed; }
  get keys(): readonly string[] { return [...this.tails.keys()]; }
  cancel(id: string): void {
    for (const controller of this.starts.get(id) ?? []) controller.abort();
  }
  close(): void {
    this.closed = true;
    for (const id of this.starts.keys()) this.cancel(id);
  }
  run(id: string, work: (signal: AbortSignal) => Promise<T>, start = false): Promise<T> {
    const controller = new AbortController();
    if (start) {
      if (this.closed) controller.abort();
      const pending = this.starts.get(id) ?? new Set<AbortController>();
      pending.add(controller);
      this.starts.set(id, pending);
    }
    const tail = this.tails.get(id);
    const run = (tail ?? Promise.resolve()).catch(() => undefined).then(() => work(controller.signal));
    this.tails.set(id, run);
    const clean = () => {
      if (this.tails.get(id) === run) this.tails.delete(id);
      const pending = this.starts.get(id);
      pending?.delete(controller);
      if (pending?.size === 0) this.starts.delete(id);
    };
    void run.then(clean, clean);
    return run;
  }
}
