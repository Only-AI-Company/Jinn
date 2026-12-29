import { existsSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCanonicalUserDataDir } from "../storage/pathMigration";
import { resolveJinnPaths } from "../storage/paths";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export type PathPolicyCategory =
  | "jinn-control"
  | "skill-discovery"
  | "credentials"
  | "other-agents-state"
  | "host-persistence"
  | "other-home";

export interface ProtectedPathRule {
  readonly category: PathPolicyCategory;
  readonly kind: "subpath" | "literal";
  readonly rawPath: string;
  readonly resolvedPath: string;
  readonly denyRead: boolean;
  readonly denyWrite: boolean;
  readonly guidance: string;
}

export interface PathPolicyCheckResult {
  readonly allowed: boolean;
  readonly canonicalPath: string;
  readonly matchedRule?: ProtectedPathRule;
  readonly reason?: string;
}

const GUIDANCE_BY_CATEGORY: Record<PathPolicyCategory, string> = {
  "jinn-control":
    "请改用对应受管工具（extensions_manage / skill_save / skill_propose / memory_record / rhythm_manage / goal_manage），不要通过通用文件工具直接修改 Jinn 控制面。",
  "skill-discovery": "请改用 skill_save（新建）或 skill_propose（修订草案待审）管理技能目录，不要通过通用文件工具直接写入。",
  credentials: "敏感凭据受密钥隔离红线保护，不允许读取或修改；请由你本人手动处理。",
  "other-agents-state": "其他程序自己的数据（会话、日志、配置）不在管辖范围。",
  "host-persistence": "宿主持久化配置与其他 Agent 目录不在 Jinn 自动修改范围内，请由你本人手动编辑。",
  "other-home": "当前实例使用的是另一份 HOME：本机账户的真实家目录属于另一个实例（包括本人的真实 Profile），不归这里读写。需要其中的某个目录时，请本人在界面里显式授权后再用。",
};

/** The path is the root itself or lies under it; compared on resolved, case-folded paths. */
function liesUnder(path: string, root: string): boolean {
  const base = toComparisonPath(resolve(root));
  const at = toComparisonPath(resolve(path));
  return at === base || at.startsWith(base.endsWith(sep) ? base : base + sep);
}

/**
 * Lexical path normalization matching Pi 1.8.0's `resolveToCwd` (`dist/utils/paths.js`):
 *   1. Normalize Unicode spaces to ASCII space
 *   2. Strip leading `@` prefix
 *   3. Expand `~` and `~/` to `homeDir`
 *   4. Convert `file://...` URLs via `fileURLToPath`
 *   5. Resolve relative paths against `cwd`
 */
export function normalizeToolPathLexical(
  rawInput: string,
  cwd: string,
  homeDir: string = homedir(),
): string {
  let normalized = rawInput.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) {
    normalized = normalized.slice(1);
  }
  if (normalized === "~") {
    normalized = homeDir;
  } else if (normalized.startsWith("~/")) {
    normalized = join(homeDir, normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // Keep original string if malformed file URL; subsequent checks will still evaluate it safely.
    }
  }

  let normalizedCwd = cwd.replace(UNICODE_SPACES, " ");
  if (normalizedCwd === "~") {
    normalizedCwd = homeDir;
  } else if (normalizedCwd.startsWith("~/")) {
    normalizedCwd = join(homeDir, normalizedCwd.slice(2));
  } else if (/^file:\/\//.test(normalizedCwd)) {
    try {
      normalizedCwd = fileURLToPath(normalizedCwd);
    } catch {
      // ignore
    }
  }

  return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizedCwd, normalized);
}

/**
 * Resolves the nearest existing ancestor via `realpathSync.native` so symlinks AND
 * on-disk case (APFS/macOS) are canonicalized even when the target leaf does not exist yet.
 */
export function resolveNativeRealpathWithTail(absPath: string): string {
  const abs = resolve(absPath);
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    cursor = parent;
  }
  try {
    const realBase = realpathSync.native(cursor);
    const tail = relative(cursor, abs);
    return tail ? resolve(realBase, tail) : realBase;
  } catch {
    return abs;
  }
}

/**
 * Full canonicalization: Pi-parity lexical normalization + native realpath resolution.
 */
export function canonicalizeToolPath(
  rawInput: string,
  cwd: string = process.cwd(),
  homeDir: string = homedir(),
): string {
  const lexical = normalizeToolPathLexical(rawInput, cwd, homeDir);
  return resolveNativeRealpathWithTail(lexical);
}

function toComparisonPath(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

function matchesRule(canonicalPath: string, rule: ProtectedPathRule): boolean {
  const candidate = toComparisonPath(canonicalPath);
  const target = toComparisonPath(rule.resolvedPath);
  if (rule.kind === "literal") {
    return candidate === target;
  }
  const prefix = target.endsWith(sep) ? target : `${target}${sep}`;
  return candidate === target || candidate.startsWith(prefix);
}

/**
 * `~/.jinn/apps` holds user-owned light apps and their local data (not Jinn's control plane).
 * Writes inside it are exempted from the blanket `~/.jinn` control-plane deny rule, while still
 * strictly gated by workspace authorization (conversations) or single-app Seatbelt roots (runner).
 */
export function isLightAppsPath(canonicalPath: string, homeDir: string = homedir()): boolean {
  const candidate = toComparisonPath(resolveNativeRealpathWithTail(canonicalPath));
  const appsRoot = toComparisonPath(resolveNativeRealpathWithTail(join(homeDir, ".jinn", "apps")));
  const prefix = appsRoot.endsWith(sep) ? appsRoot : `${appsRoot}${sep}`;
  return candidate === appsRoot || candidate.startsWith(prefix);
}

function makeRule(
  category: PathPolicyCategory,
  kind: "subpath" | "literal",
  rawPath: string,
  options: { readonly denyRead: boolean; readonly denyWrite: boolean },
): ProtectedPathRule {
  return {
    category,
    kind,
    rawPath,
    resolvedPath: resolveNativeRealpathWithTail(rawPath),
    denyRead: options.denyRead,
    denyWrite: options.denyWrite,
    guidance: GUIDANCE_BY_CATEGORY[category],
  };
}

/**
 * All canonical, env-overridden, and legacy `userDataDir` roots associated with `homeDir`.
 * Derived from `resolveJinnPaths` / `resolveCanonicalUserDataDir` (single source of truth) so
 * vault keys and managed Chrome profiles stay protected across migrations and custom overrides.
 */
function jinnUserDataRootsForHome(homeDir: string): readonly string[] {
  const roots = new Set<string>();
  const canonicalForHome = resolveJinnPaths({ homeDir: join(homeDir, ".jinn") }).userDataDir;
  roots.add(resolve(canonicalForHome));
  if (toComparisonPath(resolve(homeDir)) === toComparisonPath(resolve(homedir()))) {
    const activeCanonical = resolveCanonicalUserDataDir();
    if (activeCanonical) roots.add(resolve(activeCanonical));
    const envHome = process.env.JINN_HOME_DIR?.trim();
    if (envHome) roots.add(resolve(resolveJinnPaths({ homeDir: envHome }).userDataDir));
    const envOverride = process.env.JINN_USER_DATA_DIR?.trim();
    if (envOverride) roots.add(resolve(envOverride));
  }
  if (process.platform === "darwin") {
    roots.add(join(homeDir, "Library", "Application Support", "@jinn", "desktop"));
    roots.add(join(homeDir, "Library", "Application Support", "Jinn"));
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? join(homeDir, "AppData", "Roaming");
    roots.add(join(appData, "@jinn", "desktop"));
    roots.add(join(appData, "Jinn"));
  } else {
    roots.add(join(homeDir, ".config", "@jinn", "desktop"));
    roots.add(join(homeDir, ".config", "Jinn"));
  }
  return Array.from(roots);
}

function jinnUserDataRules(homeDir: string): readonly ProtectedPathRule[] {
  const rules: ProtectedPathRule[] = [];
  for (const root of jinnUserDataRootsForHome(homeDir)) {
    rules.push(makeRule("jinn-control", "subpath", root, { denyRead: false, denyWrite: true }));
    rules.push(makeRule("jinn-control", "subpath", join(root, "jinn", "vault"), { denyRead: true, denyWrite: true }));
    rules.push(makeRule("credentials", "subpath", join(root, "jinn", "chrome-profiles"), { denyRead: true, denyWrite: true }));
    rules.push(makeRule("credentials", "subpath", join(root, "jinn", "chrome-profiles-tmp"), { denyRead: true, denyWrite: true }));
    rules.push(makeRule("credentials", "subpath", join(root, "Partitions"), { denyRead: true, denyWrite: true }));
  }
  return rules;
}

/**
 * Single authoritative list of protected host & agent paths across four categories:
 *   1. Jinn control plane (vault unreadable; entire control plane unwritable)
 *   2. Skill discovery directories (unwritable)
 *   3. Credentials (never readable, never writable)
 *   4. Host persistence points & other AI agents (unwritable)
 *
 * For one home directory. `getProtectedPathRules` is the entry every check goes through.
 */
function protectedRulesForHome(homeDir: string): readonly ProtectedPathRule[] {
  const jinnHomeRoots = new Set<string>([join(homeDir, ".jinn")]);
  if (toComparisonPath(resolve(homeDir)) === toComparisonPath(resolve(homedir()))) {
    const envHome = process.env.JINN_HOME_DIR?.trim();
    if (envHome) jinnHomeRoots.add(resolve(envHome));
  }
  const rules: ProtectedPathRule[] = [
    // 1. Jinn control plane (derived from path SSOT + legacy Application Support roots)
    ...Array.from(jinnHomeRoots, (dir) => makeRule("jinn-control", "subpath", dir, { denyRead: false, denyWrite: true })),
    ...jinnUserDataRules(homeDir),

    // 2. Skill discovery directories
    makeRule("skill-discovery", "subpath", join(homeDir, ".agents"), { denyRead: false, denyWrite: true }),
    makeRule("skill-discovery", "subpath", join(homeDir, ".claude", "skills"), {
      denyRead: false,
      denyWrite: true,
    }),

    // 3. Credentials (never read, never write)
    makeRule("credentials", "subpath", join(homeDir, ".ssh"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, ".aws"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, ".gnupg"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, ".config", "gh"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, ".kube"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, "Library", "Keychains"), {
      denyRead: true,
      denyWrite: true,
    }),
    makeRule("credentials", "literal", join(homeDir, ".docker", "config.json"), {
      denyRead: true,
      denyWrite: true,
    }),
    makeRule("credentials", "literal", join(homeDir, ".netrc"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".npmrc"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".pypirc"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".git-credentials"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".claude", ".credentials.json"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".gemini", "oauth_creds.json"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".codex", "auth.json"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".zsh_history"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "literal", join(homeDir, ".bash_history"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, "Library", "Application Support", "Google", "Chrome"), {
      denyRead: true,
      denyWrite: true,
    }),
    makeRule("credentials", "subpath", join(homeDir, "Library", "Cookies"), { denyRead: true, denyWrite: true }),
    makeRule("credentials", "subpath", join(homeDir, "Library", "HTTPStorages"), { denyRead: true, denyWrite: true }),


    // 4. Host persistence points & other Agent configs (unwritable)
    makeRule("host-persistence", "literal", join(homeDir, ".zshenv"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "literal", join(homeDir, ".zprofile"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "literal", join(homeDir, ".zshrc"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "literal", join(homeDir, ".zlogin"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "literal", join(homeDir, ".bashrc"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "literal", join(homeDir, ".bash_profile"), {
      denyRead: false,
      denyWrite: true,
    }),
    makeRule("host-persistence", "literal", join(homeDir, ".profile"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, "Library", "LaunchAgents"), {
      denyRead: false,
      denyWrite: true,
    }),
    makeRule("host-persistence", "subpath", join(homeDir, ".claude"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, ".codex"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, ".gemini"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, ".cursor"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, ".zcode"), { denyRead: false, denyWrite: true }),
    makeRule("host-persistence", "subpath", join(homeDir, ".antigravity"), { denyRead: false, denyWrite: true }),
  ];

    // 3b. Other agents' own directories (their sessions, logs, databases, settings):
    // another program is not this one's subordinate, and its internals are not this one's business.
    for (const dir of [".zcode", ".claude", ".codex", ".cursor", ".gemini", ".antigravity"]) {
      rules.push(makeRule("other-agents-state", "subpath", join(homeDir, dir), { denyRead: true, denyWrite: true }));
    }
  return rules;
}

/**
 * The account's own home directory, wherever `HOME` points. `homedir()` follows `HOME`; this does not.
 */
function accountHomeDir(): string | null {
  try {
    const dir = userInfo().homedir;
    return dir ? resolve(dir) : null;
  } catch {
    // No account record to read (a container without one): nothing further is known to protect.
    return null;
  }
}

/**
 * The protected paths of the home in use — and, when `HOME` points somewhere else (an isolated
 * profile, as every acceptance launch and every real-model run uses), of the account's own home as
 * well. Until 2026-12-18 only the first was asked for: under another `HOME` the account's `~/.ssh`,
 * `~/.aws`, the other agents' sign-in files and Jinn's real vault were left readable and writable.
 */
export function getProtectedPathRules(homeDir: string = homedir()): readonly ProtectedPathRule[] {
  const rules = [...protectedRulesForHome(homeDir)];
  const accountHome = accountHomeDir();
  if (!accountHome || toComparisonPath(accountHome) === toComparisonPath(resolve(homeDir))) return rules;
  // A home inside the other one repeats some of its rules (or adds beside them): each path once.
  const known = new Set(rules.map((rule) => `${rule.category}|${rule.kind}|${rule.resolvedPath}`));
  for (const rule of protectedRulesForHome(accountHome)) {
    const key = `${rule.category}|${rule.kind}|${rule.resolvedPath}`;
    if (known.has(key)) continue;
    known.add(key);
    rules.push(rule);
  }
  // The rest of that home too. Protecting only credentials left the knowledge, memory and asset
  // registry of another instance readable: a real-model run under an isolated HOME (G, 2026-12-19)
  // found the person's earlier archives with Spotlight and imported those instead of doing the task.
  // A directory the person authorized, and the home in use when it lies inside, are given back by
  // the two checks below and by the shell profile.
  return [...rules, makeRule("other-home", "subpath", accountHome, { denyRead: true, denyWrite: true })];
}

/**
 * The account's own home when the home in use is another one, else null. Not null only for an
 * instance running under another `HOME` — every acceptance launch and every real-model run; never
 * the person's own Jinn on their own machine.
 */
export function otherHomeInUse(homeDir: string = homedir()): string | null {
  const accountHome = accountHomeDir();
  if (!accountHome || toComparisonPath(accountHome) === toComparisonPath(resolve(homeDir))) return null;
  return accountHome;
}

/**
 * Third kind of rule in the same policy: system tools the agent's shell must never execute.
 * They act through other processes or daemons (Apple Events, LaunchServices, launchd, privilege
 * escalation), so file-path rules cannot contain them. Enforced at kernel level via Seatbelt
 * `process-exec`; the binaries are also made unreadable so they cannot be copied into a workspace.
 */
const DENIED_EXEC_TOOLS: readonly { readonly path: string; readonly label: string }[] = [
  { path: "/usr/bin/security", label: "钥匙串工具 security" },
  { path: "/usr/bin/sudo", label: "提权工具 sudo" },
  { path: "/usr/bin/osascript", label: "自动化脚本 osascript" },
  { path: "/usr/bin/automator", label: "自动化工具 automator" },
  { path: "/usr/bin/shortcuts", label: "快捷指令 shortcuts" },
  { path: "/usr/bin/open", label: "启动应用与文件的 open" },
  { path: "/bin/launchctl", label: "登录项与守护进程的 launchctl" },
];

/**
 * Mach services the sandboxed shell may never talk to. `com.apple.SecurityServer` is the keychain:
 * cutting it off blocks every keychain client at once (`security`, git's osxkeychain helper, scripting
 * runtimes) without listing them one by one. Verified 2026-12-04: `security` can no longer search the
 * keychain while curl and Node keep completing HTTPS.
 */
export const DENIED_MACH_SERVICES: readonly string[] = ["com.apple.SecurityServer"];

export interface DeniedExecRule {
  readonly rawPath: string;
  /** The path as typed and its on-disk real path (usually identical); Seatbelt matches on-disk paths. */
  readonly resolvedPaths: readonly string[];
  readonly label: string;
}

export function getDeniedExecRules(): readonly DeniedExecRule[] {
  return DENIED_EXEC_TOOLS.map((tool) => {
    const resolved = existsSync(tool.path) ? realpathSync.native(tool.path) : tool.path;
    return { rawPath: tool.path, resolvedPaths: Array.from(new Set([tool.path, resolved])), label: tool.label };
  });
}

/**
 * Returns the policy label when `command` names one of the denied tools, else undefined.
 * A bare word is matched by file name (that is how the shell reports a PATH lookup); anything with a
 * slash must be one of the listed paths exactly, so a user file that merely shares a name is not blamed.
 */
export function findDeniedExecLabel(command: string): string | undefined {
  const trimmed = command.trim();
  const byPath = trimmed.includes("/");
  return getDeniedExecRules().find((rule) =>
    byPath ? rule.resolvedPaths.includes(trimmed) : basename(rule.rawPath) === basename(trimmed),
  )?.label;
}

export function checkReadPathPolicy(
  rawInput: string,
  cwd: string = process.cwd(),
  homeDir: string = homedir(),
): PathPolicyCheckResult {
  const canonicalPath = canonicalizeToolPath(rawInput, cwd, homeDir);
  const rules = getProtectedPathRules(homeDir);
  for (const rule of rules) {
    if (rule.category === "other-home" && (liesUnder(canonicalPath, cwd) || liesUnder(canonicalPath, homeDir))) continue;
    if (rule.denyRead && matchesRule(canonicalPath, rule)) {
      return {
        allowed: false,
        canonicalPath,
        matchedRule: rule,
        reason: `已阻止读取受保护的敏感凭据路径（${canonicalPath}）。${rule.guidance}原文件未受影响。`,
      };
    }
  }
  return { allowed: true, canonicalPath };
}

/**
 * Delegated worker private-data read boundary: in addition to baseline credential rules, a
 * delegated worker must never read the Boss's private `~/.jinn` control plane (`MEMORY.md`,
 * `sessions/*.jsonl`, `jinn-v2.sqlite`, `blobs/`, etc.) or `userDataDir` via generic file tools,
 * except an explicitly authorized light-app directory inside `~/.jinn/apps`.
 */
export function checkWorkerReadPathPolicy(
  rawInput: string,
  cwd: string = process.cwd(),
  authorizedWorkspaces: readonly string[] = [],
  homeDir: string = homedir(),
): PathPolicyCheckResult {
  const base = checkReadPathPolicy(rawInput, cwd, homeDir);
  if (!base.allowed) return base;
  const canonicalPath = base.canonicalPath;
  const privateRoots = new Set<string>([
    resolveNativeRealpathWithTail(join(homeDir, ".jinn")),
    ...jinnUserDataRootsForHome(homeDir).map((root) => resolveNativeRealpathWithTail(root)),
  ]);
  const envHome = process.env.JINN_HOME_DIR?.trim();
  if (envHome) privateRoots.add(resolveNativeRealpathWithTail(envHome));
  for (const root of privateRoots) {
    if (!liesUnder(canonicalPath, root)) continue;
    if (isLightAppsPath(canonicalPath, homeDir) && isPathInsideWorkspaces(canonicalPath, authorizedWorkspaces, cwd, homeDir)) {
      return base;
    }
    return {
      allowed: false,
      canonicalPath,
      reason: `已阻止后台委派伙伴读取主 Agent 的私有数据目录（${canonicalPath}）。委派任务仅允许访问当前任务授权的工作目录；如需读取知识库或资产，请使用主 Agent 授予的只读工具。原文件未受影响。`,
    };
  }
  return base;
}

export function checkWritePathPolicy(
  rawInput: string,
  cwd: string = process.cwd(),
  homeDir: string = homedir(),
): PathPolicyCheckResult {
  const canonicalPath = canonicalizeToolPath(rawInput, cwd, homeDir);
  const rules = getProtectedPathRules(homeDir);
  for (const rule of rules) {
    if (rule.category === "other-home" && (liesUnder(canonicalPath, cwd) || liesUnder(canonicalPath, homeDir))) continue;
    if (rule.denyWrite && matchesRule(canonicalPath, rule)) {
      if (rule.category === "jinn-control" && isLightAppsPath(canonicalPath, homeDir)) continue;
      return {
        allowed: false,
        canonicalPath,
        matchedRule: rule,
        reason: `已阻止写入受保护的系统目录或配置文件（${canonicalPath}）。${rule.guidance}原文件未受影响。`,
      };
    }
  }
  return { allowed: true, canonicalPath };
}

export function isPathInsideWorkspaces(
  canonicalPath: string,
  authorizedWorkspaces: readonly string[],
  cwd: string = process.cwd(),
  homeDir: string = homedir(),
): boolean {
  if (authorizedWorkspaces.length === 0) return false;
  const candidate = toComparisonPath(canonicalizeToolPath(canonicalPath, cwd, homeDir));
  return authorizedWorkspaces.some((workspace) => {
    const root = toComparisonPath(canonicalizeToolPath(workspace, cwd, homeDir));
    const rel = relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}
