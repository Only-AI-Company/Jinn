/**
 * Single shared Electron security-fuse configuration for Jinn.
 *
 * Both the development runtime shell (`scripts/run-desktop-dev.mjs`) and the
 * release packager (`apps/desktop/scripts/afterPack.mjs`) must flip the exact
 * same switch set, so a packaged build can never be weaker than the dev host.
 *
 *   - RunAsNode, EnableNodeOptionsEnvironmentVariable,
 *     EnableNodeCliInspectArguments: off. Any local process could otherwise
 *     drive the signed Jinn binary in Node mode and pass the Keychain helper's
 *     parent-process signature check.
 *   - EnableEmbeddedAsarIntegrityValidation, OnlyLoadAppFromAsar: on. The app
 *     payload only loads from the signed, hash-pinned `app.asar`
 *     (`ElectronAsarIntegrity` in `Info.plist`, written by electron-builder).
 */

/**
 * Target values for the five security fuses, keyed by the `FuseV1Options`
 * member names of `@electron/fuses`. Plain data on purpose: this module is
 * loadable without `@electron/fuses` being resolvable from `scripts/`.
 */
export const SECURITY_FUSES = {
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
};

/**
 * Applies {@link SECURITY_FUSES} to an Electron binary or `.app` bundle.
 *
 * @param {string} target Path to an `.app` bundle or the Electron executable.
 * @param {{ flipFuses: Function, FuseVersion: { V1: string }, FuseV1Options: Record<string, number> }} fuses
 *        The `@electron/fuses` module namespace of the caller.
 * @returns {Promise<import("@electron/fuses").FuseConfigResult>} The flipFuses result.
 */
export async function applySecurityFuses(target, fuses) {
  const { flipFuses, FuseVersion, FuseV1Options } = fuses;
  const config = { version: FuseVersion.V1 };
  for (const [name, enabled] of Object.entries(SECURITY_FUSES)) {
    const option = FuseV1Options[name];
    if (option === undefined) {
      throw new Error(`@electron/fuses has no FuseV1Options.${name}; check the installed version.`);
    }
    config[option] = enabled;
  }
  return flipFuses(target, config);
}
