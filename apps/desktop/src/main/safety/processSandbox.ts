import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize, resolve , dirname } from "node:path";
import { buildWorkspaceSeatbeltProfile, isMacOsSandboxAvailable } from "./seatbeltSandbox";
import { resolveNativeRealpathWithTail } from "./pathPolicy";

/**
 * How every local child process that is not the person's own shell is started: an external worker,
 * a local MCP server. Each runs inside a Seatbelt profile — it may reach the network and write only
 * where it was authorized — and is refused, not started unsandboxed, where the sandbox is absent: a
 * worker that runs without one is a worker writing anywhere.
 *
 * Two classes, because they need different things to read:
 *   - a local MCP server is a stranger's program. It may not read what is nobody's business: other
 *     agents' sign-in files, Jinn's own files, browser profiles, shell history.
 *   - an external worker is a known agent's own program, and must read its own sign-in file to work.
 *     It gets everything above except the sign-in files named as its own by whoever starts it; the
 *     other agents' stay closed to it. Where a starter names none, all stay closed.
 */

export type SandboxedClass = "mcp" | "worker";

export interface SandboxedCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export type SandboxedStart =
  | { readonly kind: "sandboxed"; readonly start: SandboxedCommand }
  /** Why nothing was started, in the order a person reads it: what, what to do, what is safe. */
  | { readonly kind: "refused"; readonly reason: string };

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const MACOS_SYSTEM_CERT_FILE = "/etc/ssl/cert.pem";

/**
 * Environment for a sandboxed child process. Seatbelt blocks `com.apple.SecurityServer` to keep
 * macOS Keychain closed, which also stops Rust/OpenSSL TLS stacks from loading root CAs through
 * Security.framework. Providing the read-only system trust bundle lets HTTPS succeed without
 * weakening Keychain isolation; an explicit caller `SSL_CERT_FILE` is always respected.
 */
export function sandboxedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform === "darwin" && !baseEnv.SSL_CERT_FILE && existsSync(MACOS_SYSTEM_CERT_FILE)) {
    return { ...baseEnv, SSL_CERT_FILE: MACOS_SYSTEM_CERT_FILE };
  }
  return baseEnv;
}

export const SANDBOX_UNAVAILABLE_REASON =
  "这台电脑上没有可用的系统沙箱，所以这个进程没有启动、没有读写任何文件。" +
  "Jinn 只在 macOS 的系统沙箱里运行外部工具；请确认 /usr/bin/sandbox-exec 存在后再试。" +
  "你的文件和设置都原样未动。";

/** Caches a package manager fills the first time it runs a server (`npx`, `uvx`); nothing else of the home directory. */
const PACKAGE_MANAGER_CACHES: readonly string[] = [".npm/_npx", ".npm/_cacache", ".cache/uv", "Library/Caches/uv", ".local/share/uv"];

/** What no foreign program may so much as read: Jinn's own files, the browsers' stores, the shell's memory. */
const NOBODY_READS: readonly string[] = [
  ".jinn",
  "Library/Application Support/@jinn",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Arc",
  "Library/Application Support/Firefox",
  "Library/Application Support/Vivaldi",
  "Library/Application Support/Opera Software",
  "Library/Cookies",
  "Library/HTTPStorages",
  ".zsh_history",
  ".bash_history",
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
];

/** Other agents' sign-in files: a stranger's server may not read them; a worker must read its own, and cannot be given only its own. */
const OTHER_AGENTS_SIGN_IN: readonly string[] = [".codex", ".claude/.credentials.json", ".gemini/oauth_creds.json", ".config/gh/hosts.yml"];

/**
 * Other agents' own directories — their sessions, logs, databases and settings. Not one agent's
 * business but its own: another program is not this one's subordinate, and diagnosing or proposing
 * changes to it is out of scope, whoever asks. A worker named with a directory of its own gets that
 * one (it cannot run without its own state); every other agent's stays closed.
 */
const OTHER_AGENTS_STATE: readonly string[] = [".zcode", ".claude", ".codex", ".cursor", ".gemini", ".antigravity"];

export interface SandboxOptions {
  /** A stranger's server (`mcp`) or a known agent's own program (`worker`); see the module's note. */
  readonly kind?: SandboxedClass;
  /** For a worker: the sign-in files (under the home directory) that are its own and it may read. */
  readonly ownSignIns?: readonly string[];
  /**
   * For a worker: directories (under the home directory) that are this agent's own — its sessions,
   * plugins and settings — and that it may write as it would run from a terminal. Nothing else of
   * the person's opens to it: the rules protecting every other agent's files stay.
   */
  readonly ownStateDirs?: readonly string[];
  /** More directories it may write, each absolute. */
  readonly granted?: readonly string[];
  /** Design/review worker: the workspace is readable but never writable; only tmp and ownStateDirs are writable. */
  readonly readOnlyWorkspace?: boolean;
  /** Exact task paths that must stay read-only even when located below a writable temp root. */
  readonly readOnlyRoots?: readonly string[];
  /** The person's home directory, from which everything private is named; this process's own unless said. */
  readonly home?: string;
}

/**
 * What one sign-in path owns under the home directory. A file sign-in (`.codex/auth.json`) owns its
 * directory; a directory sign-in (`.gemini/antigravity-cli`) owns only itself — so a sibling like
 * `.gemini/oauth_creds.json` stays closed to that worker.
 */
function signInOwnedRoot(home: string, path: string): string {
  const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = trimmed.split("/").pop() ?? "";
  const parent = dirname(trimmed);
  if (!base.includes(".") || !parent || parent === ".") return join(home, trimmed);
  return join(home, parent);
}

/**
 * The command as it must be started to run inside the sandbox. The sandbox's executable becomes
 * the command and the real one its argument, so the caller still spawns one child, pipes and all.
 */
export function sandboxedStart(command: string, args: readonly string[], authorized: readonly string[], options: SandboxOptions = {}): SandboxedStart {
  if (!isMacOsSandboxAvailable()) return { kind: "refused", reason: SANDBOX_UNAVAILABLE_REASON };
  const kind = options.kind ?? "worker";
  const home = options.home ?? homedir();
  const ownStatePaths = kind === "worker" ? (options.ownStateDirs ?? []).map((dir) => join(home, dir)) : [];
  // A read-only workspace is never added to the writable roots: only tmp and the agent's own state
  // directories stay writable, enforced by the Seatbelt profile itself.
  const writableRoots =
    options.readOnlyWorkspace === true
      ? ownStatePaths
      : [...authorized, ...(options.granted ?? []), ...ownStatePaths];
  const roots = writableRoots.filter((dir) => dir.trim().length > 0).map((dir) => resolveNativeRealpathWithTail(resolve(dir)));
  const ownSignInPaths = kind === "worker" ? (options.ownSignIns ?? []).map((own) => join(home, own)) : [];
  // Everything an agent is named as owning: its own state directories, plus what each sign-in owns
  // (a file's directory, or a directory sign-in itself). Other agents' sibling roots stay closed.
  const ownEverything = [...ownStatePaths, ...(options.ownSignIns ?? []).map((signIn) => signInOwnedRoot(home, signIn))];
  // A rule is dropped when what it names lies under something the worker owns, OR when an owned
  // path lies under what the rule names (a protected parent directory such as `.gemini` must not
  // block the worker's own `.gemini/antigravity-cli`). Sibling rules stay in force.
  const ownsPath = (rulePath: string): boolean => {
    const at = join(home, rulePath).toLowerCase();
    return ownEverything.some((owned) => {
      const base = owned.toLowerCase();
      return at === base || at.startsWith(`${base}/`) || base.startsWith(`${at}/`);
    });
  };
  const profile = buildWorkspaceSeatbeltProfile(roots, home, {
    extraWritable: kind === "mcp" ? PACKAGE_MANAGER_CACHES.map((cache) => join(home, cache)) : [],
    allowReadOverrides: [...ownSignInPaths, ...ownStatePaths],
    allowWriteOverrides: ownStatePaths,
    extraUnreadable: [
      ...NOBODY_READS,
      ...OTHER_AGENTS_STATE.filter((rule) => !ownsPath(rule)),
      ...OTHER_AGENTS_SIGN_IN.filter((rule) => !ownsPath(rule)),
    ].map((path) => join(home, path)),
    denyWriteSubpaths: options.readOnlyWorkspace === true
      ? (options.readOnlyRoots ?? []).filter((path) => resolve(path) !== "/")
      : [],
  });
  return { kind: "sandboxed", start: { command: SANDBOX_EXEC, args: ["-p", profile, command, ...args] } };
}

/** Throws the refusal: for a caller whose whole purpose is starting that one process. */
export function requireSandboxedStart(command: string, args: readonly string[], authorized: readonly string[], options: SandboxOptions = {}): SandboxedCommand {
  const start = sandboxedStart(command, args, authorized, options);
  if (start.kind === "refused") throw new Error(start.reason);
  return start.start;
}

/** Every process group started in the sandbox, so none outlives the app. */
const liveGroups = new Set<number>();

// At exit only: a group whose pipes never closed (a worker that outlived its stop) is still held
// here by its pid. The number could in principle belong to a newer process by then; that takes a
// full wrap of the pid counter within one run of the app, and the alternative is leaving workers
// running after quit.
process.once("exit", () => {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

/**
 * How a sandboxed child must be spawned and stopped. The sandbox's executable does not replace
 * itself with the program it starts: it stays as the parent, and the program is its child — so
 * killing the child Node holds kills only the wrapper and leaves the program running with the
 * pipes still open. Each one therefore gets a process group of its own, and stopping means
 * stopping the group.
 */
export function sandboxedSpawnOptions(): { readonly detached: true } {
  return { detached: true };
}

/** The child as its callers hold it: the same object, except that a kill reaches the whole group. */
export function sandboxedHandle<T extends ChildProcess>(child: T): T {
  if (child.pid !== undefined) liveGroups.add(child.pid);
  child.once("close", () => {
    if (child.pid !== undefined) liveGroups.delete(child.pid);
  });
  return new Proxy<T>(child, {
    get(target, member): unknown {
      if (member === "kill") {
        return (signal: NodeJS.Signals = "SIGTERM"): boolean => {
          // The wrapper first, so it starts no more work; then everything it started.
          target.kill(signal);
          if (target.pid === undefined) return target.killed;
          try {
            process.kill(-target.pid, signal);
          } catch {
            // The group is already gone.
          }
          return true;
        };
      }
      const value: unknown = Reflect.get(target, member, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
