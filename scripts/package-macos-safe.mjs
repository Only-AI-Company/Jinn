/**
 * Single Canonical macOS Release Packager (`release/mac-arm64/Jinn.app`).
 *
 * Strictly enforces Owner's release discipline:
 *   1. Never overwrite or remove a `.app` bundle whose Main or Helper processes are active.
 *   2. Builds and signs `jinn-keychain-helper` so the packaged app unlocks the existing Keychain vault.
 *   3. Always write in-place to the single canonical `release/mac-arm64/Jinn.app` path.
 *   4. Reuses local Electron dist when available to avoid redundant downloads.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const appDir = join(root, "apps", "desktop");
const outputDir = join(root, "release");
const bundlePath = join(outputDir, "mac-arm64", "Jinn.app");
const verifyScript = join(root, "scripts", "verify-release-security.mjs");
const allowUnsignedDev = process.argv.includes("--allow-unsigned-dev");
const buildDmg = process.argv.includes("--dmg");
const version = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).version;
const dmgPath = join(outputDir, `Jinn-${version}-arm64.dmg`);

function assertBundleInactive(targetBundle) {
  const res = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  // Not being able to look is not the same as nothing running.
  if (res.status !== 0 || !res.stdout) {
    throw new Error(`Could not list running processes (ps exited with ${res.status ?? res.signal}); refusing to overwrite the bundle.`);
  }
  const active = res.stdout.split("\n").filter((line) => line.includes(targetBundle));
  if (active.length > 0) {
    throw new Error(
      `Refusing to overwrite active Jinn.app bundle (${targetBundle}). Quit running processes first:\n${active.join("\n")}`,
    );
  }
}

function discoverSigningIdentity() {
  const explicit = process.env.JINN_KEYCHAIN_HELPER_SIGN_IDENTITY?.trim() || process.env.JINN_SIGN_IDENTITY?.trim();
  if (explicit) return explicit;
  const res = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  if (res.status !== 0) return "-";
  const match = res.stdout.match(/"((?:Developer ID Application|Apple Development):[^"]+)"/);
  return match?.[1] ?? "-";
}

function run(cmd, args, extraEnv = {}) {
  const result = spawnSync(cmd, args, {
    cwd: appDir,
    stdio: "inherit",
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
      ...extraEnv,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed with exit code ${result.status ?? result.signal}`);
  }
}

const identity = discoverSigningIdentity();
/** What the helper is signed with: the developer identity, or ad hoc where there is none. */
const signEnv = { JINN_KEYCHAIN_HELPER_SIGN_IDENTITY: identity };

if (identity === "-" && !allowUnsignedDev) {
  throw new Error(
    "No usable Apple code-signing identity (security find-identity returned none). " +
      "The Jinn Keychain helper cannot be signed, so packaging is refused. " +
      "Run `pnpm package:mac -- --allow-unsigned-dev` for a local development build only.",
  );
}
if (allowUnsignedDev) {
  console.warn(
    "======================================================================\n" +
      "WARNING --allow-unsigned-dev: the bundle and the Jinn Keychain helper\n" +
      "are signed ad hoc only. This build is for local development only and\n" +
      "must never be distributed.\n" +
      "======================================================================\n",
  );
}

assertBundleInactive(bundlePath);
run("pnpm", ["exec", "electron-vite", "build"], signEnv);
// Always: the helper is rebuilt and signed with exactly its entitlements — ad hoc where no developer
// identity exists — so nothing stale or unsigned ships in the bundle.
run("node", [join(root, "scripts", "build-jinn-keychain-helper.mjs")], signEnv);
assertBundleInactive(bundlePath);

const localElectron = join(appDir, "node_modules", "electron", "dist");
// electron-builder 26 asks for the certificate name without its kind prefix and chooses the
// appropriate certificate itself; codesign (the keychain helper) still gets the full identity.
const builderIdentity =
  identity === "-" ? identity : identity.replace(/^(?:Developer ID Application|Apple Development):\s*/u, "");
const builderArgs = [
  "exec",
  "electron-builder",
  "--dir",
  "--mac",
  "--arm64",
  `--config.directories.output=${outputDir}`,
  `--config.mac.identity=${builderIdentity}`,
];
if (existsSync(join(localElectron, "Electron.app"))) {
  builderArgs.push(`--config.electronDist=${localElectron}`);
}

run("pnpm", builderArgs, signEnv);
console.log(`Canonical macOS bundle ready: ${bundlePath}`);

// Release discipline: the bundle must pass the security re-verification before
// this script reports success.
const verify = spawnSync(process.execPath, [verifyScript, ...(allowUnsignedDev ? ["--allow-unsigned-dev"] : [])], { stdio: "inherit" });
if (verify.error) throw verify.error;
if (verify.status !== 0) {
  throw new Error(`Release security verification failed (exit ${verify.status ?? verify.signal}). See the report above.`);
}
console.log("Release security verification passed.");

if (buildDmg) {
  rmSync(dmgPath, { force: true });
  const staging = mkdtempSync(join(tmpdir(), "jinn-dmg-"));
  try {
    const volumeRoot = join(staging, "Jinn");
    mkdirSync(volumeRoot);
    run("ditto", [bundlePath, join(volumeRoot, "Jinn.app")]);
    symlinkSync("/Applications", join(volumeRoot, "Applications"));
    run("hdiutil", ["create", "-volname", "Jinn", "-srcfolder", volumeRoot, "-format", "UDZO", dmgPath]);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  if (identity === "-") {
    console.warn("DMG is ad hoc signed only (unsigned development build).");
  } else {
    run("codesign", ["--timestamp", "--sign", identity, dmgPath]);
    run("codesign", ["--verify", "--strict", "--verbose=2", dmgPath]);
  }
  run("hdiutil", ["verify", dmgPath]);
  console.log(`DMG ready: ${dmgPath}`);
}
