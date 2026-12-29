/**
 * Normal Electron Vite development with a cached signed macOS runtime shell.
 * Reuses the exact macOS Keychain KEK (`com.jinn.engine.vault` / `dek-kek-v1`)
 * and `~/Library/Application Support/@jinn/desktop` data so zero API keys or
 * browser logins need to be re-entered.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = realpathSync(resolve(import.meta.dirname, ".."));
const applySecurityFuses = (await import(join(root, "scripts", "electron-fuses.config.mjs"))).applySecurityFuses;
const appDir = join(root, "apps", "desktop");
const require = createRequire(join(appDir, "package.json"));
const devIdentifier = "com.jinn.desktop.development";
const prepareOnly = process.argv.includes("--prepare-only");
const verifyHostRequested = process.argv.includes("--verify-host");

const assertBundleInactive = (targetBundle) => {
  const res = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  if (res.status !== 0) return;
  const active = res.stdout.split("\n").filter((line) => line.includes(targetBundle));
  if (active.length > 0) {
    throw new Error(`Refusing to modify active runtime (${targetBundle}). Quit running processes first:\n${active.join("\n")}`);
  }
};

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: appDir, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status ?? result.signal}`);
  return result;
};

const capture = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: appDir, encoding: "utf8", timeout: 30000, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${(result.stderr ?? "").trim().slice(-500)}`);
  }
  return result.stdout;
};

const signingInfo = (path) => {
  const result = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", path], { encoding: "utf8" });
  if (result.status !== 0) return {};
  const lines = result.stderr + result.stdout;
  return {
    team: /^TeamIdentifier=(.+)$/m.exec(lines)?.[1],
    identifier: /^Identifier=(.+)$/m.exec(lines)?.[1],
  };
};

const helperPath = (bundle) =>
  join(bundle, "Contents", "Resources", "app.asar.unpacked", "out", "native", "jinn-keychain-helper");
const binaryPath = (bundle) => join(bundle, "Contents", "MacOS", "Electron");
const gateInput = JSON.stringify({ operation: "verify-caller", value: "", allowUserInteraction: false });

function verifyHost(bundle, expectedTeam) {
  capture("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  const host = signingInfo(bundle);
  const helper = signingInfo(helperPath(bundle));
  if (
    !host.team ||
    host.team === "not set" ||
    host.identifier !== devIdentifier ||
    helper.team !== host.team ||
    (expectedTeam && host.team !== expectedTeam)
  ) {
    throw new Error("Development host signing identity does not match Jinn.");
  }
  const denied = spawnSync(helperPath(bundle), [], { input: gateInput, encoding: "utf8", timeout: 15000 });
  if (denied.status !== 1 || !/^JINN_KEYCHAIN_FAILURE caller -?\d+$/m.test(denied.stderr ?? "") || denied.stdout) {
    throw new Error("Development helper accepted an unrelated caller.");
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  const accepted = capture(binaryPath(bundle), ["--jinn-dev-verify-caller"], { env, timeout: 45000 });
  if (!/^JINN_DEVELOPMENT_CALLER_PASS$/m.test(accepted)) {
    throw new Error("Signed development host cannot call the Keychain helper.");
  }
}

async function prepareMacHost() {
  const electronRoot = resolve(require.resolve("electron/package.json"), "..");
  const sourceBundle = join(electronRoot, "dist", "Electron.app");
  const helperSource = join(appDir, "native", "jinn-keychain-helper", "main.swift");
  const version = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).version;
  const cache = join(root, "node_modules", ".cache", "jinn-dev-host");
  const bundle = join(cache, "Jinn Development Host.app");
  const fingerprintPath = join(cache, "fingerprint");
  mkdirSync(cache, { recursive: true, mode: 0o700 });

  const fingerprint = createHash("sha256")
    .update(root)
    .update(version)
    .update(readFileSync(join(electronRoot, "package.json")))
    .update(readFileSync(helperSource))
    .update(readFileSync(join(appDir, "resources", "entitlements.mac.plist")))
    .update(readFileSync(join(appDir, "electron-builder.yml")))
    .digest("hex");

  const release = join(root, "release", "mac-arm64", "Jinn.app");
  const releaseInfo = existsSync(release) ? signingInfo(release) : {};
  const expectedTeam = releaseInfo.team && releaseInfo.team !== "not set" ? releaseInfo.team : undefined;

  if (existsSync(bundle) && existsSync(fingerprintPath) && readFileSync(fingerprintPath, "utf8") === fingerprint) {
    try {
      if (verifyHostRequested) {
        verifyHost(bundle, expectedTeam);
        console.log("[Jinn dev] Reusing and verified signed Electron development runtime.");
      } else {
        console.log("[Jinn dev] Reusing signed Electron development runtime (fast path).");
      }
      return binaryPath(bundle);
    } catch (error) {
      console.warn("[Jinn dev] Cached development runtime verification failed:", error.message);
    }
  }

  assertBundleInactive(bundle);
  const identity =
    process.env.JINN_KEYCHAIN_HELPER_SIGN_IDENTITY?.trim() ||
    capture("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).match(
      /"((?:Developer ID Application|Apple Development):[^"]+)"/,
    )?.[1];
  if (!identity) {
    throw new Error("当前终端没有可用的 Apple 签名身份。请在本机已登录的终端运行 pnpm dev；无需重新录入模型密钥。");
  }

  console.log("[Jinn dev] Preparing signed Electron runtime once (preserves existing Keychain vault).");
  const stage = mkdtempSync(join(cache, "prepare-"));
  const candidate = join(stage, "Jinn Development Host.app");
  try {
    run("/usr/bin/ditto", [sourceBundle, candidate]);
    const resources = join(candidate, "Contents", "Resources");
    const bootstrap = join(stage, "bootstrap");
    mkdirSync(bootstrap, { mode: 0o700 });
    writeFileSync(
      join(bootstrap, "package.json"),
      JSON.stringify({ name: "@jinn/desktop", version, main: "main.mjs", type: "module" }),
    );
    writeFileSync(
      join(bootstrap, "main.mjs"),
      `
import { app } from "electron";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const checkout = ${JSON.stringify(appDir)};
if (process.argv.includes("--jinn-dev-verify-caller")) {
  const helper = join(process.resourcesPath, "app.asar.unpacked", "out", "native", "jinn-keychain-helper");
  const result = spawnSync(helper, [], { input: ${JSON.stringify(gateInput)}, encoding: "utf8", timeout: 15000 });
  if (result.status === 1 && result.stderr.trim() === "JINN_KEYCHAIN_FAILURE request 6" && !result.stdout) {
    console.log("JINN_DEVELOPMENT_CALLER_PASS");
    process.exit(0);
  }
  console.error("JINN_DEVELOPMENT_CALLER_FAIL");
  process.exit(1);
}
delete process.env.JINN_USER_DATA_DIR;
if (process.env.ELECTRON_RENDERER_URL) {
  const url = new URL(process.env.ELECTRON_RENDERER_URL);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Jinn development requires a loopback Vite server");
  }
}
app.setAppPath(checkout);
await import(pathToFileURL(join(checkout, "out", "main", "index.js")).href);
`,
    );

    const asar = require("@electron/asar");
    const asarPath = join(resources, "app.asar");
    await asar.createPackage(bootstrap, asarPath);
    rmSync(join(resources, "default_app.asar"), { force: true });

    const plist = require("plist");
    const infoPath = join(candidate, "Contents", "Info.plist");
    const info = plist.parse(readFileSync(infoPath, "utf8"));
    info.CFBundleIdentifier = devIdentifier;
    info.CFBundleName = "Jinn Development Host";
    info.CFBundleDisplayName = "Jinn";
    info.NSAppleEventsUsageDescription =
      "Jinn 需要通过 macOS 自动化访问「日历」与「提醒事项」，用于按需读写日程、同步提醒以及触发白名单到点任务。";
    info.ElectronAsarIntegrity = {
      "Resources/app.asar": {
        algorithm: "SHA256",
        hash: createHash("sha256").update(asar.getRawHeader(asarPath).headerString).digest("hex"),
      },
    };
    writeFileSync(infoPath, plist.build(info));

    const native = helperPath(candidate);
    mkdirSync(resolve(native, ".."), { recursive: true, mode: 0o700 });
    run("swiftc", [
      "-O",
      "-D",
      "JINN_DEVELOPMENT_HOST",
      "-framework",
      "Security",
      "-framework",
      "CryptoKit",
      "-o",
      native,
      helperSource,
    ]);

    const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");
    await applySecurityFuses(candidate, { flipFuses, FuseVersion, FuseV1Options });

    const osxSign = require("@electron/osx-sign");
    const signApp = osxSign.signAsync ?? osxSign.sign;
    await signApp({
      app: candidate,
      identity,
      platform: "darwin",
      binaries: [native],
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: (file) => ({
        timestamp: "none",
        ...(file === candidate
          ? {
              entitlements: [
                "com.apple.security.cs.allow-jit",
                "com.apple.security.cs.disable-library-validation",
                "com.apple.security.automation.apple-events",
              ],
            }
          : {}),
      }),
    });

    verifyHost(candidate, expectedTeam);
    assertBundleInactive(bundle);
    rmSync(bundle, { recursive: true, force: true });
    renameSync(candidate, bundle);
    writeFileSync(fingerprintPath, fingerprint, { mode: 0o600 });
    console.log("[Jinn dev] Signed Electron runtime prepared and verified.");
    return binaryPath(bundle);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const electron = process.platform === "darwin" ? await prepareMacHost() : undefined;
  if (!prepareOnly) {
    const env = { ...process.env };
    if (electron) env.ELECTRON_EXEC_PATH = electron;
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn("pnpm", ["exec", "electron-vite", "dev", ...process.argv.slice(2)], {
      cwd: appDir,
      env,
      stdio: "inherit",
    });
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill(signal));
    child.on("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.on("exit", (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
    });
  }
} catch (error) {
  console.error("[Jinn dev]", error.message);
  process.exitCode = 1;
}
