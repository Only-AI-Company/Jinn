import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DENIED_MACH_SERVICES,
  getDeniedExecRules,
  getProtectedPathRules,
  isLightAppsPath,
  otherHomeInUse,
  resolveNativeRealpathWithTail,
} from "./pathPolicy";

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

function isUnder(path: string, root: string): boolean {
  const base = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(base);
}

let cachedLoginPath: string | null | undefined;

/**
 * Resolves the user's login shell PATH once outside Seatbelt, so packaged Electron apps get
 * Homebrew/nvm/uv/cargo binaries without spawning `/bin/zsh -l` inside Seatbelt on every command
 * (which triggers noisy `Operation not permitted` stderr on `~/.zsh_history` / Keychain rc hooks).
 */
function resolveCachedLoginPath(): string | null {
  if (cachedLoginPath !== undefined) return cachedLoginPath;
  if (process.platform !== "darwin") {
    cachedLoginPath = null;
    return null;
  }
  try {
    const out = execFileSync("/bin/zsh", ["-l", "-c", 'printf "%s" "$PATH"'], {
      timeout: 3_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    cachedLoginPath = out.length > 0 ? out : null;
  } catch {
    cachedLoginPath = null;
  }
  return cachedLoginPath;
}

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatRuleEntry(kind: "subpath" | "literal", resolvedPath: string): string {
  return `  (${kind} "${escapeSeatbeltString(resolvedPath)}")`;
}

/**
 * Generates a macOS Seatbelt (`sandbox-exec`) profile directly from `pathPolicy.ts`, which stays the
 * single source of every rule:
 *   1. Network remains enabled by default so dev/research commands (`npm`, `git`, `curl`) work.
 *   2. Denied mach services (the keychain) are unreachable from the sandboxed shell at all.
 *   3. Denied exec tools cannot be run — and cannot be copied into a workspace, since their binaries
 *      are unreadable as data.
 *   4. Credential content reads (`(deny file-read-data ...)`) are denied at the OS kernel level
 *      for all `denyRead` rules, while `file-read-metadata` remains permitted.
 *   5. Filesystem writes are denied globally (`(deny file-write*)`) and allowed ONLY inside
 *      authorized workspaces plus temp/device paths.
 *   6. All four protected categories (`denyWrite` rules) are placed LAST so even when `$HOME` is
 *      authorized as a workspace, Seatbelt's last-match-wins semantics block writes to the Jinn
 *      control plane, skill dirs, credentials, and host persistence points.
 */
/** Further rules for a profile: what else may be written, what else may not even be read. */
export interface ProfileExtras {
  readonly extraWritable?: readonly string[];
  readonly extraUnreadable?: readonly string[];
  /** Paths that remain read-only even when they sit under a generally writable temporary root. */
  readonly denyWriteSubpaths?: readonly string[];
  /** Paths exempted from baseline `denyRead` (e.g. a known worker CLI's own sign-in file). */
  readonly allowReadOverrides?: readonly string[];
  /**
   * Directories exempt from `denyWrite`: a known agent's own, when it is the worker. A rule is
   * dropped when the directory it names, or a file under it, lies in one of these.
   */
  readonly allowWriteOverrides?: readonly string[];
  /**
   * Close the account's own home, and Spotlight with it, when the home in use is another one. For the
   * agent's shell: from an isolated instance it must not read the person's real profile. Not for a
   * process started as a server or a worker: its own code may live under that home.
   */
  readonly closeOtherHome?: boolean;
}

export function buildWorkspaceSeatbeltProfile(
  authorizedWorkspaces: readonly string[],
  homeDir?: string,
  extras: ProfileExtras = {},
): string {
  const roots = Array.from(new Set(authorizedWorkspaces.map((w) => resolveNativeRealpathWithTail(w))));
  const allowWriteSubpaths = [
    ...roots,
    "/tmp",
    "/private/tmp",
    "/private/var/tmp",
    "/private/var/folders",
    "/var/folders",
    // Where a profile says more may be written: a package manager's cache, a directory the person listed.
    ...(extras.extraWritable ?? []),
  ];

  // Seatbelt matches the on-disk path: a temporary directory is a link to a private one.
  const writeSubpathRules = allowWriteSubpaths.map((p) => formatRuleEntry("subpath", resolveNativeRealpathWithTail(p))).join("\n");

  // What an agent was named as owning: it may read that, and every protected rule that names
  // something under it is dropped — its own directory is its own, down to its sign-in file.
  const readOwned = (extras.allowReadOverrides ?? []).map((p) => resolveNativeRealpathWithTail(p).toLowerCase());
  const ownedBy = (path: string): boolean => {
    const at = path.toLowerCase();
    // Either direction: the agent owns a directory and the rule names something in it, or the
    // agent owns one file and the rule names the directory around it.
    return readOwned.some((base) => at === base || at.startsWith(`${base}/`) || base.startsWith(`${at}/`));
  };
  // The closure of the account's home comes with its flag alone; without it that home is open to this process.
  const allRules = getProtectedPathRules(homeDir).filter((rule) => extras.closeOtherHome === true || rule.category !== "other-home");
  const otherHomeRules = allRules.filter((rule) => rule.category === "other-home");
  const rules = allRules.filter((rule) => rule.category !== "other-home");
  const writeOverrides = (extras.allowWriteOverrides ?? []).map((p) => resolveNativeRealpathWithTail(p).toLowerCase());
  const withinWriteOverrides = (path: string): boolean => {
    const at = path.toLowerCase();
    return writeOverrides.some((base) => at === base || at.startsWith(`${base}/`));
  };
  const otherHomeReadEntries = Array.from(
    new Set(
      otherHomeRules
        .filter((r) => r.denyRead && !ownedBy(r.resolvedPath))
        .map((r) => formatRuleEntry(r.kind, r.resolvedPath)),
    ),
  ).join("\n");
  const denyReadEntries = Array.from(
    new Set(
      rules
        .filter((r) => r.denyRead && !ownedBy(r.resolvedPath))
        .map((r) => formatRuleEntry(r.kind, r.resolvedPath)),
    ),
  ).join("\n");

  const denyWriteEntries = Array.from(
    new Set(
      rules
        .filter((r) => r.denyWrite && !withinWriteOverrides(r.resolvedPath))
        .map((r) => formatRuleEntry(r.kind, r.resolvedPath)),
    ),
  ).join("\n");

  const deniedExecLiterals = Array.from(
    new Set(getDeniedExecRules().flatMap((rule) => rule.resolvedPaths)),
  )
    .map((p) => formatRuleEntry("literal", p))
    .join("\n");
  // Under another HOME the account's home is closed (see `getProtectedPathRules`). Spotlight would
  // still name what is in it, so it is closed with it: a real-model run listed the person's files
  // through it before reading them.
  const otherHome = extras.closeOtherHome ? otherHomeInUse(homeDir) : null;
  const deniedMachEntries = [
    ...DENIED_MACH_SERVICES,
    ...(otherHome ? ["com.apple.metadata.mds", "com.apple.metadata.mds.spotlight"] : []),
  ].map((service) => `  (global-name "${escapeSeatbeltString(service)}")`).join("\n");
  // Authorized workspaces explicitly inside `~/.jinn/apps` (a bound light-app dir or LightAppRunner
  // serving one app) override the blanket `~/.jinn` denyWrite rule via Seatbelt last-match-wins.
  // Authorizing `$HOME` never matches here, so `~/.jinn` stays completely locked down.
  const lightAppWriteRules = roots
    .filter((root) => isLightAppsPath(root, homeDir))
    .map((root) => formatRuleEntry("subpath", root))
    .join("\n");
  // Given back AFTER the coarse `other-home` deny, and STRICTLY BEFORE specific credential / vault /
  // control-plane denies so Seatbelt last-match-wins NEVER re-opens `.ssh`, `.jinn/runtime-data/jinn/vault`,
  // `Library/Keychains`, etc. under a nested HOME or granted directory. Write access stays governed
  // exclusively by `writeSubpathRules` and `denyWriteEntries`.
  const givenBackRead = otherHome
    ? [homeDir, ...roots]
        .filter((candidate): candidate is string => candidate !== undefined && resolve(candidate) !== resolve(otherHome) && isUnder(resolve(candidate), otherHome))
        .map((candidate) => formatRuleEntry("subpath", resolveNativeRealpathWithTail(candidate)))
        .join("\n")
    : "";

  return [
    "(version 1)",
    "(allow default)",
    "(deny mach-lookup",
    deniedMachEntries,
    ")",
    "(deny process-exec",
    deniedExecLiterals,
    ")",
    ...(otherHomeReadEntries.trim().length > 0 ? ["(deny file-read-data", otherHomeReadEntries, ")"] : []),
    ...(givenBackRead.trim().length > 0 ? ["(allow file-read*", givenBackRead, ")"] : []),
    "(deny file-read-data",
    denyReadEntries,
    deniedExecLiterals,
    ")",
    "(deny file-write*)",
    "(allow file-write*",
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper")',
    writeSubpathRules,
    ")",
    // An empty deny group would still deny everything: it is left out when nothing is left to deny.
    ...(denyWriteEntries.trim().length > 0 ? ["(deny file-write*", denyWriteEntries, ")"] : []),
    ...(lightAppWriteRules.trim().length > 0 ? ["(allow file-write*", lightAppWriteRules, ")"] : []),
    // Read denies last: a path the person may write is still one foreign code may not read.
    ...(extras.extraUnreadable?.length
      ? ["(deny file-read-data", ...extras.extraUnreadable.map((p) => formatRuleEntry("subpath", resolveNativeRealpathWithTail(p))), ")"]
      : []),
    // If a worker is explicitly authorized for a light app inside `~/.jinn/apps` while `~/.jinn` is in
    // `extraUnreadable`, keep only that authorized light-app directory readable (never vault/sessions).
    ...(extras.extraUnreadable?.length && lightAppWriteRules.trim().length > 0
      ? ["(allow file-read-data", lightAppWriteRules, ")"]
      : []),
    ...(extras.denyWriteSubpaths?.length
      ? ["(deny file-write*", ...extras.denyWriteSubpaths.map((p) => formatRuleEntry("subpath", resolveNativeRealpathWithTail(p))), ")"]
      : []),
  ].join("\n");
}

export function isMacOsSandboxAvailable(): boolean {
  return process.platform === "darwin" && existsSync(MACOS_SANDBOX_EXEC);
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Wraps a shell command for the Seatbelt sandbox. The command runs in non-login `/bin/bash --norc --noprofile`
 * with the user's cached login PATH (resolved once outside Seatbelt) and temp-redirected CLI caches,
 * eliminating per-call `/bin/zsh -l` startup overhead and `~/.zsh_history`/Keychain stderr noise.
 *
 * Only for a machine that has the sandbox: the caller that might not checks `isMacOsSandboxAvailable`
 * first and refuses the command instead.
 */
export function wrapCommandInSeatbelt(
  command: string,
  authorizedWorkspaces: readonly string[],
  readOnlyRoots: readonly string[] = [],
  extraUnreadable: readonly string[] = [],
): string {
  const profile = buildWorkspaceSeatbeltProfile(authorizedWorkspaces, undefined, {
    closeOtherHome: true,
    denyWriteSubpaths: readOnlyRoots.filter((path) => resolve(path) !== "/"),
    ...(extraUnreadable.length > 0 ? { extraUnreadable } : {}),
  });
  const loginPath = resolveCachedLoginPath();
  const cacheBase = join(tmpdir(), "jinn-cli-cache");
  const envExports = [
    ...(loginPath ? [`export PATH=${shellQuote(loginPath)}`] : []),
    ...(process.platform === "darwin" && existsSync("/etc/ssl/cert.pem")
      ? ['export SSL_CERT_FILE="${SSL_CERT_FILE:-/etc/ssl/cert.pem}"']
      : []),
    `export npm_config_cache=${shellQuote(join(cacheBase, "npm"))}`,
    `export UV_CACHE_DIR=${shellQuote(join(cacheBase, "uv"))}`,
    `export PIP_CACHE_DIR=${shellQuote(join(cacheBase, "pip"))}`,
    `export XDG_CACHE_HOME=${shellQuote(join(cacheBase, "xdg"))}`,
    "export PYTHONDONTWRITEBYTECODE=1",
  ].join("; ");
  const wrapped = `${envExports}; ${command}`;
  return `${MACOS_SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/bash --norc --noprofile -c ${shellQuote(wrapped)}`;
}
