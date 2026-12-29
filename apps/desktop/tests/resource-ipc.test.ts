import { describe, expect, it, vi } from "vitest";
import { registerResourceIpcHandlers } from "../src/main/ipc/resourceIpc";
import type { TrustedIpcHandle } from "../src/main/ipc/trustedHandle";

describe("resource IPC", () => {
  it("exposes bounded read-only task and artifact indexes through registered handlers", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const handle = ((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }) as TrustedIpcHandle;
    const listTasks = vi.fn(async (filter: { limit: number }) => {
      expect(filter).toEqual({ limit: 200 });
      return [{ id: "tsk-1" }];
    });
    const listArtifacts = vi.fn(async (filter: { limit: number }) => {
      expect(filter).toEqual({ limit: 200 });
      return [{ id: "art-1" }];
    });

    registerResourceIpcHandlers({
      resolver: {} as never,
      tasks: { listTasks } as never,
      artifacts: { list: listArtifacts } as never,
    }, handle);

    await expect(handlers.get("jinn:resources:listTasks")?.({})).resolves.toEqual([{ id: "tsk-1" }]);
    await expect(handlers.get("jinn:resources:listArtifacts")?.({})).resolves.toEqual([{ id: "art-1" }]);
    expect(listTasks).toHaveBeenCalledTimes(1);
    expect(listArtifacts).toHaveBeenCalledTimes(1);
  });
});
