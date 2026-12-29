import { afterEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  // The guard tells the native view to freeze only when the whole set switches on or off.
  setOverlayActive: vi.fn<(active: boolean) => Promise<void>>(),
}));

vi.mock("@/lib/bridge", () => ({
  getJinnApi: () => ({ browser: { setOverlayActive: mock.setOverlayActive } }),
}));

const { acquireOverlay, bindOverlayGuard, hasOverlays } = await import("@/store/overlayRegistry");

/** Every release a test acquired, so the module-singleton set starts each test empty. */
const releases: Array<() => void> = [];

function acquire(holderId: string): () => void {
  const release = acquireOverlay(holderId);
  releases.push(release);
  return release;
}

afterEach(() => {
  while (releases.length > 0) releases.pop()?.();
  mock.setOverlayActive.mockReset();
});

describe("overlay registry: who needs the freeze, not how many times", () => {
  it("one holder freezes; releasing it unfreezes", () => {
    expect(hasOverlays()).toBe(false);

    const release = acquire("modal-1");
    expect(hasOverlays()).toBe(true);
    expect(mock.setOverlayActive).toHaveBeenCalledTimes(1);
    expect(mock.setOverlayActive).toHaveBeenCalledWith(true);

    release();
    expect(hasOverlays()).toBe(false);
    expect(mock.setOverlayActive).toHaveBeenCalledWith(false);
  });

  it("releasing twice is a no-op: closing and then unmounting cannot steal another holder's freeze", () => {
    const releaseMine = acquire("menu-1");
    const releasePicker = acquire("picker-1");

    releaseMine();
    releaseMine();
    expect(hasOverlays()).toBe(true);
    // Still exactly one switch-on from the two acquisitions, no switch-off in between.
    expect(mock.setOverlayActive).toHaveBeenCalledTimes(1);

    releasePicker();
    expect(hasOverlays()).toBe(false);
    expect(mock.setOverlayActive).toHaveBeenLastCalledWith(false);
  });

  it("the freeze ends only when the last holder lets go, and intermediate holders never touch the switch", () => {
    const releaseA = acquire("dialog-a");
    const releaseB = acquire("dialog-b");
    expect(mock.setOverlayActive).toHaveBeenCalledTimes(1);

    releaseA();
    expect(hasOverlays()).toBe(true);
    expect(mock.setOverlayActive).toHaveBeenCalledTimes(1);

    releaseB();
    expect(hasOverlays()).toBe(false);
    expect(mock.setOverlayActive).toHaveBeenLastCalledWith(false);
  });
});

describe("overlay registry: the wiring a missed close callback used to break", () => {
  it("what a component's effect registers while open is what its cleanup releases — on unmount too", () => {
    // The exact effect body `useOverlayGuard` runs: React calls the returned function when the
    // surface closes or the component unmounts, whether or not `onOpenChange(false)` fired first.
    const cleanup = bindOverlayGuard(true, "picker-⌘K");
    expect(hasOverlays()).toBe(true);

    // The page switch unmounts the picker with its panel still open: cleanup runs anyway.
    cleanup?.();
    expect(hasOverlays()).toBe(false);
  });

  it("an effect that never activated cleans up to nothing", () => {
    expect(bindOverlayGuard(false, "picker-closed")).toBeUndefined();
    expect(hasOverlays()).toBe(false);
    expect(mock.setOverlayActive).not.toHaveBeenCalled();
  });

  it("a cleanup React runs twice still releases exactly once", () => {
    const cleanup = bindOverlayGuard(true, "select-open");
    cleanup?.();
    expect(() => cleanup?.()).not.toThrow();
    expect(hasOverlays()).toBe(false);
  });
});
