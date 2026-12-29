/**
 * electron-builder `afterPack` hook: applies the shared Jinn security fuses and
 * strips Electron's fallback `default_app.asar` from the packed bundle.
 *
 * Runs after electron-builder wrote `ElectronAsarIntegrity` into `Info.plist`
 * (the hook does not touch `app.asar`, so the pinned header hash stays valid)
 * and before electron-builder's signing pass, so the fuse-flipped framework
 * binary and the rest of the bundle are sealed in the same signing run.
 */
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { applySecurityFuses } from "../../../scripts/electron-fuses.config.mjs";

const require = createRequire(import.meta.url);
const { FuseVersion, FuseV1Options, flipFuses } = require("@electron/fuses");

/**
 * @param {import("app-builder-lib").AfterPackContext} context
 */
export default async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") {
    return;
  }
  const productName = context.packager.appInfo.productFilename;
  const appPath = join(context.appOutDir, `${productName}.app`);
  if (!existsSync(appPath)) {
    throw new Error(`afterPack: expected bundle is missing: ${appPath}`);
  }

  const defaultAppAsar = join(appPath, "Contents", "Resources", "default_app.asar");
  if (existsSync(defaultAppAsar)) {
    rmSync(defaultAppAsar);
    console.log(`[afterPack] Removed Electron fallback app: ${defaultAppAsar}`);
  }

  await applySecurityFuses(appPath, { flipFuses, FuseVersion, FuseV1Options });
  console.log(`[afterPack] Security fuses applied to: ${appPath}`);
}
