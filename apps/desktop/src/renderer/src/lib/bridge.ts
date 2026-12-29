import type { JinnDesktopApi } from "@shared/ipc";

export function getJinnApi(): JinnDesktopApi | undefined {
  return window.jinn;
}
