import type { PiLoadedMcpConfig } from "./mcpConfigLoader";

/**
 * What one resolution of the extension configuration produced, in the form a session can use directly.
 *
 * The App resolves once (`ExtensionManager.reload()`): it installs what is missing, which may touch the
 * network, and ends with local directories only. Every session loader is built from this snapshot and
 * never resolves or installs anything itself.
 */
export interface ExtensionSnapshot {
  /** Enabled Pi packages as local directories — built-in, official, community, and already-installed npm or git packages. */
  readonly packageRoots: readonly string[];
  /** Enabled extension files: `~/.jinn/extensions/*.ts` and the `extensions` entries of the Pi settings. */
  readonly localExtensionPaths: readonly string[];
  /** Directories searched for skills. */
  readonly skillDirs: readonly string[];
  /** The package carrying the redlines. A session that did not load it is not started. */
  readonly safetyRoot: string;
  /** MCP servers with their secrets resolved in memory; empty when none is configured. */
  readonly mcpConfig: PiLoadedMcpConfig;
}
