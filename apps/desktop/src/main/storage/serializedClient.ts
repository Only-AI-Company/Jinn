import type { Client, Transaction } from "@libsql/client";

/** Keep one local SQLite connection owned until its transaction has ended. */
export function serializeLocalClient(client: Client): Client {
  let tail = Promise.resolve();
  const acquire = async (): Promise<() => void> => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    return release;
  };
  const wrapTransaction = (tx: Transaction, release: () => void): Transaction => {
    let released = false;
    const finish = (): void => { if (!released) { released = true; release(); } };
    return new Proxy(tx, {
      get(target, key) {
        if (key === "commit" || key === "rollback") return async () => {
          try { await target[key](); } finally { finish(); }
        };
        if (key === "close") return () => { try { target.close(); } finally { finish(); } };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return new Proxy(client, {
    get(target, key) {
      if (key === "transaction") return async (...args: unknown[]) => {
        const release = await acquire();
        try { return wrapTransaction(await Reflect.apply(target.transaction, target, args), release); }
        catch (error) { release(); throw error; }
      };
      if (key === "execute" || key === "batch" || key === "executeMultiple" || key === "migrate") {
        return async (...args: unknown[]) => {
          const release = await acquire();
          try { return await Reflect.apply(target[key], target, args); } finally { release(); }
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
