/**
 * Light apps: small local programs the person (or the agent) builds under `~/.jinn/apps`.
 *
 * Two kinds share one manifest:
 *   - `static`: a folder of files Jinn serves read-only on `127.0.0.1`.
 *   - `service`: a command Jinn runs sandboxed, which must answer a health check on `127.0.0.1`.
 *
 * Nothing here is vendor-specific. The host only scans the manifest, starts the program, and
 * reports a URL; the page embeds it in the existing workbench browser.
 */

import type { LightAppKind, LightAppView } from "./hostBridge";
export type { LightAppKind, LightAppStatus, LightAppView } from "./hostBridge";

export interface LightAppManifest {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon?: string;
  readonly kind: LightAppKind;
  /** `static`: the file served at `/`, relative to the app folder. Defaults to `index.html`. */
  readonly entry?: string;
  /** `service`: the program to run. Required for that kind. */
  readonly command?: string;
  /** Arguments for `command`; `{{port}}` is replaced with the port the app was given. */
  readonly args?: readonly string[];
  /** `service`: the path polled until the program is ready. Defaults to `/health`. */
  readonly healthPath?: string;
  /** `service`: how long to wait for the health check. Defaults to 15000. */
  readonly startupTimeoutMs?: number;
  /** Optional free-form domain metadata passthrough (open extension surface). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface LightAppUninstallResult {
  readonly uninstalled: boolean;
  readonly id: string;
  readonly dirPath: string;
  readonly stoppedRuntime: boolean;
  readonly removedDirectory: boolean;
  readonly clearedAutoStart: boolean;
}

export interface LightAppsApi {
  list(): Promise<readonly LightAppView[]>;
  launch(id: string): Promise<LightAppView>;
  stop(id: string): Promise<LightAppView>;
  restart(id: string): Promise<LightAppView>;
  setAutoStart(id: string, enabled: boolean): Promise<LightAppView>;
  uninstall(id: string, options?: { readonly confirmed?: boolean }): Promise<LightAppUninstallResult>;
  /** The most recent output lines (80 at most), oldest first. */
  getLogs(id: string): Promise<readonly string[]>;
  openAppsDir(): Promise<void>;
  openAppDir(id: string): Promise<void>;
}
