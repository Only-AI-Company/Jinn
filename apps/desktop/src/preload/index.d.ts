import type { JinnDesktopApi } from "@shared/ipc";

declare global {
  interface Window {
    readonly jinn?: JinnDesktopApi;
  }
}

export {};
