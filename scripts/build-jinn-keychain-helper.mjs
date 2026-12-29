import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const source = resolve(root, "apps/desktop/native/jinn-keychain-helper/main.swift");
const output = resolve(process.argv[2] ?? resolve(root, "apps/desktop/out/native/jinn-keychain-helper"));
const entitlements = resolve(root, "apps/desktop/resources/entitlements.helper.plist");
const identity = process.env["JINN_KEYCHAIN_HELPER_SIGN_IDENTITY"]?.trim() || discoverIdentity();

mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
// Note: file-based macOS Keychain requires SecKeychainSetUserInteractionAllowed for silent startup; suppress only that known macOS 10.10 deprecation notice.
run("swiftc", ["-O", "-suppress-warnings", "-framework", "Security", "-framework", "CryptoKit", "-o", output, source]);
// Hardened runtime with the minimal entitlements (no JIT / unsigned-executable-memory /
// library-validation exemptions); electron-builder keeps this signature (mac.signIgnore).
run("codesign", ["--force", "--options", "runtime", "--timestamp=none", "--entitlements", entitlements, "--sign", identity, output]);
run("codesign", ["--verify", "--strict", "--verbose=2", output]);
console.log(`Signed Jinn Keychain Helper: ${output}`);

function discoverIdentity() {
  const result = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Unable to inspect code-signing identities: ${result.stderr}`);
  const match = result.stdout.match(/"((?:Developer ID Application|Apple Development):[^"]+)"/);
  if (!match?.[1]) {
    throw new Error("A Developer ID Application or Apple Development identity is required to sign the Jinn Keychain Helper");
  }
  return match[1];
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`);
}
