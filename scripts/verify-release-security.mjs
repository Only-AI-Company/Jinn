/**
 * Read-only re-verification of the canonical macOS release bundle
 * (`release/mac-arm64/Jinn.app`). Fails loudly (non-zero) unless every check
 * passes; never modifies the artifact:
 *
 *   1. Security fuses: reads the fuse bytes embedded after the sentinel in the
 *      Electron Framework binary (`0x31` = on, `0x30` = off) and asserts the
 *      five security fuses match scripts/electron-fuses.config.mjs.
 *   2. `default_app.asar` is gone.
 *   3. `jinn-keychain-helper` is signed and carries none of the broad
 *      code-signing exemptions (allow-jit / allow-unsigned-executable-memory /
 *      disable-library-validation).
 *   4. `app.asar` no longer ships the renderer-only dependencies.
 *   5. `Info.plist` pins `ElectronAsarIntegrity` for `app.asar` (required once
 *      EnableEmbeddedAsarIntegrityValidation is on, otherwise the app cannot
 *      launch).
 *   6. Every Electron helper keeps library validation on, and none may load
 *      through DYLD environment variables.
 *   7. The bundle is signed by an identity, not ad hoc (unless re-verifying a
 *      `--allow-unsigned-dev` build).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { SECURITY_FUSES } from "./electron-fuses.config.mjs";

const root = resolve(import.meta.dirname, "..");
const bundle = join(root, "release", "mac-arm64", "Jinn.app");
const requireFromDesktop = createRequire(join(root, "apps", "desktop", "package.json"));

const FRAMEWORK_PATH = join(
  bundle,
  "Contents",
  "Frameworks",
  "Electron Framework.framework",
  "Versions",
  "A",
  "Electron Framework",
);
const HELPER_PATH = join(
  bundle,
  "Contents",
  "Resources",
  "app.asar.unpacked",
  "out",
  "native",
  "jinn-keychain-helper",
);
const DEFAULT_APP_ASAR = join(bundle, "Contents", "Resources", "default_app.asar");
const APP_ASAR = join(bundle, "Contents", "Resources", "app.asar");
const INFO_PLIST = join(bundle, "Contents", "Info.plist");
const HELPER_APPS = ["Jinn Helper.app", "Jinn Helper (GPU).app", "Jinn Helper (Plugin).app", "Jinn Helper (Renderer).app"].map((name) =>
  join(bundle, "Contents", "Frameworks", name),
);
/** An ad hoc build is a development artifact; re-verifying one has to say so. */
const allowUnsignedDev = process.argv.includes("--allow-unsigned-dev");

const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "utf8");
const FUSE_ON = 0x31;
const FUSE_OFF = 0x30;
/** Fuse byte order right after the sentinel's `01 09` version header. */
const FUSE_BYTE_NAMES = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
];
/** Renderer-only packages that Vite bundles into out/renderer; never shipped. */
const RENDERER_ONLY_PACKAGES = [
  "@xterm/xterm",
  "@xterm/addon-fit",
  "@xterm/addon-search",
  "@xterm/addon-web-links",
  "class-variance-authority",
  "clsx",
  "cmdk",
  "lucide-react",
  "motion",
  "radix-ui",
  "react",
  "react-dom",
  "react-resizable-panels",
  "remark-breaks",
  "sonner",
  "streamdown",
  "tailwind-merge",
  "unist-util-visit",
  "zustand",
];
const FORBIDDEN_HELPER_ENTITLEMENTS = [
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.disable-library-validation",
];

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
};

const describeFuse = (byte) => {
  if (byte === FUSE_ON) return "on";
  if (byte === FUSE_OFF) return "off";
  return `unexpected byte 0x${byte.toString(16)}`;
};

function checkFuses() {
  if (!existsSync(FRAMEWORK_PATH)) {
    record("Electron Framework binary present", false, `missing: ${FRAMEWORK_PATH}`);
    return;
  }
  const binary = readFileSync(FRAMEWORK_PATH);
  const offset = binary.indexOf(FUSE_SENTINEL);
  if (offset < 0) {
    record("Fuse sentinel present", false, `sentinel ${JSON.stringify(FUSE_SENTINEL.toString("utf8"))} not found in Electron Framework`);
    return;
  }
  const header = offset + FUSE_SENTINEL.length;
  const version = binary[header];
  const wireLength = binary[header + 1];
  if (version !== 0x01 || wireLength !== 0x09) {
    record("Fuse wire header", false, `expected 01 09 after the sentinel, got ${version.toString(16)} ${wireLength.toString(16)} (Electron version changed?)`);
    return;
  }
  const bytes = binary.subarray(header + 2, header + 2 + FUSE_BYTE_NAMES.length);
  const rendering = FUSE_BYTE_NAMES.map((name, index) => `  ${name} = ${describeFuse(bytes[index])}`).join("\n");
  let failures = 0;
  for (const [name, expected] of Object.entries(SECURITY_FUSES)) {
    if (expected === undefined) continue;
    const index = FUSE_BYTE_NAMES.indexOf(name);
    const actualOn = bytes[index] === FUSE_ON;
    if ((expected && !actualOn) || (!expected && bytes[index] !== FUSE_OFF)) {
      failures += 1;
    }
  }
  record(
    "Security fuses match electron-fuses.config.mjs",
    failures === 0,
    failures === 0
      ? `all five security fuses compliant:\n${rendering}`
      : `${failures} fuse(s) non-compliant:\n${rendering}`,
  );
}

function checkDefaultAppAsar() {
  record(
    "default_app.asar removed",
    !existsSync(DEFAULT_APP_ASAR),
    existsSync(DEFAULT_APP_ASAR) ? `still present: ${DEFAULT_APP_ASAR}` : "not in the bundle",
  );
}

function checkHelperEntitlements() {
  if (!existsSync(HELPER_PATH)) {
    record("jinn-keychain-helper present", false, `missing: ${HELPER_PATH}`);
    return;
  }
  // `--entitlements :-` prints the entitlements to stdout (errors go to stderr).
  const probe = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", ":-", HELPER_PATH], { encoding: "buffer" });
  if (probe.status !== 0) {
    const stderr = (probe.stderr ?? Buffer.alloc(0)).toString("utf8").trim();
    record(
      "jinn-keychain-helper is signed",
      false,
      `codesign -d exited with ${probe.status ?? probe.signal}: ${stderr.slice(-300)}`,
    );
    return;
  }
  const entitlements = (probe.stdout ?? Buffer.alloc(0)).toString("latin1");
  const hits = FORBIDDEN_HELPER_ENTITLEMENTS.filter((key) => entitlements.includes(key));
  record(
    "jinn-keychain-helper carries no broad code-signing exemptions",
    hits.length === 0,
    hits.length === 0
      ? "no allow-jit / allow-unsigned-executable-memory / disable-library-validation"
      : `forbidden entitlement(s) present: ${hits.join(", ")}`,
  );
}

/** What Electron helper processes are allowed: what V8 needs. Nothing else. */
const HELPER_ONLY_ENTITLEMENTS = ["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory"];

function checkElectronHelpers() {
  for (const helperApp of HELPER_APPS) {
    const executable = join(helperApp, "Contents", "MacOS", basename(helperApp, ".app"));
    if (!existsSync(executable)) {
      record(`helper present: ${basename(helperApp)}`, false, `missing: ${executable}`);
      continue;
    }
    const probe = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", ":-", executable], { encoding: "buffer" });
    const entitlements = (probe.stdout ?? Buffer.alloc(0)).toString("latin1");
    const hits = [
      ...FORBIDDEN_HELPER_ENTITLEMENTS.filter((key) => !HELPER_ONLY_ENTITLEMENTS.includes(key)),
      "com.apple.security.cs.allow-dyld-environment-variables",
    ].filter((key) => entitlements.includes(key));
    record(
      `${basename(helperApp)} keeps library validation`,
      probe.status === 0 && hits.length === 0,
      probe.status !== 0
        ? `codesign -d exited with ${probe.status ?? probe.signal}`
        : hits.length === 0
          ? "no disable-library-validation, no dyld environment variables"
          : `forbidden entitlement(s) present: ${hits.join(", ")}`,
    );
  }
}

function checkSignature() {
  const probe = spawnSync("/usr/bin/codesign", ["-dvv", bundle], { encoding: "utf8" });
  const details = `${probe.stderr ?? ""}`.trim();
  const adHoc = details.includes("Signature=adhoc") || !details.includes("Authority=");
  const signature = details.split("\n").find((line) => line.startsWith("Authority=")) ?? "none";
  record(
    "bundle signed with an identity",
    probe.status === 0 && (!adHoc || allowUnsignedDev),
    allowUnsignedDev
      ? `development build allowed: ${signature}`
      : adHoc
        ? "ad hoc signature: not distributable"
        : signature,
  );
}

function checkAsarDependencies() {
  if (!existsSync(APP_ASAR)) {
    record("app.asar present", false, `missing: ${APP_ASAR}`);
    return;
  }
  const asar = requireFromDesktop("@electron/asar");
  const entries = asar.listPackage(APP_ASAR).map((entry) => String(entry).replace(/^[/\\]+/, ""));
  const shipped = RENDERER_ONLY_PACKAGES.filter((name) => {
    const prefix = `node_modules/${name}`;
    return entries.some((entry) => entry === prefix || entry.startsWith(`${prefix}/`));
  });
  record(
    "app.asar ships no renderer-only dependencies",
    shipped.length === 0,
    shipped.length === 0
      ? `none of the ${RENDERER_ONLY_PACKAGES.length} renderer-only packages found in app.asar`
      : `renderer-only packages still shipped in app.asar: ${shipped.join(", ")}`,
  );
}

function checkAsarIntegrityPin() {
  if (!existsSync(INFO_PLIST)) {
    record("Info.plist present", false, `missing: ${INFO_PLIST}`);
    return;
  }
  const plist = requireFromDesktop("plist");
  const info = plist.parse(readFileSync(INFO_PLIST, "utf8"));
  const pin = info.ElectronAsarIntegrity?.["Resources/app.asar"];
  record(
    "ElectronAsarIntegrity pins Resources/app.asar",
    Boolean(pin?.hash && pin?.algorithm),
    pin ? `algorithm ${pin.algorithm}, hash ${String(pin.hash).slice(0, 12)}...` : "missing from Info.plist (app would refuse to start with the integrity fuse on)",
  );
}

if (!existsSync(bundle)) {
  console.error(`Release bundle not found: ${bundle}\nRun \`pnpm package:mac\` first.`);
  process.exit(1);
}

console.log(`Verifying release bundle: ${bundle}`);
checkFuses();
checkDefaultAppAsar();
checkHelperEntitlements();
checkElectronHelpers();
checkAsarDependencies();
checkAsarIntegrityPin();
checkSignature();

let failed = 0;
for (const { name, ok, detail } of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) {
    failed += 1;
    console.log(`      ${detail}`);
  }
}
if (failed > 0) {
  console.error(`\n${failed} of ${results.length} checks failed.`);
  process.exit(1);
}
console.log(`\nAll ${results.length} checks passed.`);
