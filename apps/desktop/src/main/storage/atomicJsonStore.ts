import { randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import lockfile from "proper-lockfile";

/**
 * The single storage primitive for every small JSON state file (`~/.jinn/config.json`,
 * `providers.json`, ...): a retrying file lock + atomic `.tmp → fsync → rename` write +
 * corrupt-file protection that never silently resets a file it could not parse.
 *
 * Corrupt-file contract: when a JSON file fails to parse (or fails its shape validation),
 * the original bytes are preserved as `<file>.corrupt-<timestamp>` ONCE per process and a
 * structured `CorruptJsonFileError` (path + backupPath + cause) is thrown. Callers that must
 * survive a corrupt file at boot (user-facing config) catch it via
 * `readJsonFileSyncOrDefault`, which also records a startup warning; strict read-modify-write
 * paths (provider data) let the error propagate so the corrupt original is never overwritten.
 */

/** `proper-lockfile` defaults to `retries: 0`; concurrent writers would die with ELOCKED. */
const LOCK_RETRIES = { retries: 5, minTimeout: 40, maxTimeout: 300 } as const;
/**
 * Budget for the synchronous retry loop (proper-lockfile's sync API cannot retry itself). Past
 * `stale` a lock left behind by a crashed process is detected and removed by proper-lockfile,
 * so the loop only has to outlive that window.
 */
const SYNC_LOCK_MAX_WAIT_MS = 2500;
const SYNC_LOCK_STALE_MS = 2000;

export function withFileLockSync<T>(target: string, fn: () => T): T {
  mkdirSync(dirname(target), { recursive: true });
  const deadline = Date.now() + SYNC_LOCK_MAX_WAIT_MS;
  let release: (() => void) | null = null;
  let delay: number = LOCK_RETRIES.minTimeout;
  let lastError: unknown;
  while (release === null) {
    try {
      release = lockfile.lockSync(target, { realpath: false, stale: SYNC_LOCK_STALE_MS });
    } catch (error) {
      lastError = error;
      if (Date.now() + delay >= deadline) break;
      sleepSync(delay);
      delay = Math.min(delay * 2, LOCK_RETRIES.maxTimeout);
    }
  }
  if (!release) {
    throw lastError;
  }
  try {
    return fn();
  } finally {
    release();
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Per-target in-process queues. Within one Electron main process, contenders line up and touch
 * the OS lock one at a time — without this, 20 simultaneous writers all back off on the same
 * exponential schedule and exhaust the retry window with ELOCKED before their turn arrives.
 * The retrying OS lock underneath remains the guard against a genuinely concurrent process.
 */
const lockQueues = new Map<string, Promise<void>>();

export async function withFileLock<T>(target: string, fn: () => Promise<T> | T): Promise<T> {
  const key = resolve(target);
  const ahead = lockQueues.get(key) ?? Promise.resolve();
  let releaseTurn: () => void;
  const turn = new Promise<void>((resolveTurn) => {
    releaseTurn = resolveTurn;
  });
  const entry = ahead.then(() => turn);
  lockQueues.set(key, entry);
  entry.then(() => {
    if (lockQueues.get(key) === entry) lockQueues.delete(key);
  });

  await ahead;
  // The turn must release even if acquiring the OS lock fails, or the queue would deadlock.
  try {
    mkdirSync(dirname(target), { recursive: true });
    const release = await lockfile.lock(target, { realpath: false, retries: LOCK_RETRIES });
    try {
      return await fn();
    } finally {
      await release();
    }
  } finally {
    releaseTurn!();
  }
}

export interface StartupWarning {
  readonly path: string;
  /** Where the original bytes of an unreadable file were preserved, if a backup was made. */
  readonly backupPath: string | null;
  readonly message: string;
  readonly at: string;
}

const startupWarnings: StartupWarning[] = [];
const warnedPaths = new Set<string>();

const warningListeners = new Set<(warning: StartupWarning) => void>();

/**
 * Records a non-fatal storage problem for the main process to surface to the person — at boot, or
 * as it happens, since many files are first read long after boot.
 */
export function recordStartupWarning(warning: Omit<StartupWarning, "at">): void {
  if (warnedPaths.has(warning.path)) return;
  warnedPaths.add(warning.path);
  const recorded = { ...warning, at: new Date().toISOString() };
  startupWarnings.push(recorded);
  for (const listener of warningListeners) listener(recorded);
}

/** Calls `listener` for each warning recorded from now on. Returns what stops it. */
export function onStartupWarning(listener: (warning: StartupWarning) => void): () => void {
  warningListeners.add(listener);
  return () => {
    warningListeners.delete(listener);
  };
}

/** Read-only view (does not clear) — main process decides how to surface these. */
export function peekStartupWarnings(): readonly StartupWarning[] {
  return startupWarnings;
}

/** Returns and clears the startup warnings; intended for the boot dialog in the main process. */
export function drainStartupWarnings(): readonly StartupWarning[] {
  const drained = [...startupWarnings];
  startupWarnings.length = 0;
  return drained;
}

/** First corruption of a given path backs the file up; later hits reuse that backup. */
const corruptBackupsByPath = new Map<string, string>();

export class CorruptJsonFileError extends Error {
  readonly path: string;
  readonly backupPath: string | null;

  constructor(path: string, backupPath: string | null, cause: unknown) {
    const where = backupPath ? `；原文件已备份到 ${backupPath}` : "；原文件此前已备份，未重复备份";
    super(`配置文件损坏，已拒绝覆盖（${path}）${where}。`, { cause });
    this.name = "CorruptJsonFileError";
    this.path = path;
    this.backupPath = backupPath;
  }
}

/** Preserves the unreadable original as `<file>.corrupt-<timestamp>`; idempotent per process. */
export function backupCorruptFileSync(filePath: string): string | null {
  const existing = corruptBackupsByPath.get(filePath);
  if (existing) return existing;
  if (!existsSync(filePath)) return null;
  const backupPath = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(filePath, backupPath);
  corruptBackupsByPath.set(filePath, backupPath);
  return backupPath;
}

function corruptError(filePath: string, cause: unknown): CorruptJsonFileError {
  return new CorruptJsonFileError(filePath, backupCorruptFileSync(filePath), cause);
}

/**
 * Strict read: returns `null` for a missing file; a file that fails to parse or validate is
 * backed up and surfaced as `CorruptJsonFileError` instead of silently returning a default.
 */
export function readJsonFileSync<T>(filePath: string, validate?: (value: unknown) => T): T | null {
  if (!existsSync(filePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (cause) {
    throw corruptError(filePath, cause);
  }
  if (!validate) return parsed as T;
  try {
    return validate(parsed);
  } catch (cause) {
    throw corruptError(filePath, cause);
  }
}

/**
 * Resilient read for boot-critical user config: a corrupt file is backed up, the problem is
 * recorded as a startup warning, and the caller runs on `fallback` instead of crashing.
 */
export function readJsonFileSyncOrDefault<T>(
  filePath: string,
  fallback: T,
  validate?: (value: unknown) => T,
): T {
  try {
    const value = readJsonFileSync(filePath, validate);
    return value === null ? fallback : value;
  } catch (error) {
    if (!(error instanceof CorruptJsonFileError)) throw error;
    recordStartupWarning({
      path: error.path,
      backupPath: error.backupPath,
      message: `配置文件损坏，已改用默认值运行；原文件备份在 ${error.backupPath ?? "未知位置"}。`,
    });
    return fallback;
  }
}

/**
 * Creates the file with `initial` content when missing. MUST run inside the target's lock —
 * creating the file outside the lock races with another process doing the same atomic write.
 */
export function ensureJsonFileSync(filePath: string, initial: unknown, mode: number = 0o600): void {
  withFileLockSync(filePath, () => {
    if (!existsSync(filePath)) {
      writeJsonFileSync(filePath, initial, { mode });
    }
  });
}

export interface AtomicWriteOptions {
  readonly mode?: number;
}

/** Atomic write: sibling `.tmp-<pid>-<uuid>` → fsync → rename. Caller must hold the file's lock. */
export function writeJsonFileSync(filePath: string, value: unknown, options?: AtomicWriteOptions): void {
  writeTextFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function writeTextFileAtomic(filePath: string, content: string, options?: AtomicWriteOptions): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  const handle = openSync(tempPath, "wx", options?.mode ?? 0o600);
  try {
    writeSync(handle, content);
    fsyncSync(handle);
    renameSync(tempPath, filePath);
  } finally {
    closeSync(handle);
    try {
      unlinkSync(tempPath);
    } catch {
      // Already renamed away — nothing to clean up.
    }
  }
}

/**
 * Locked read-modify-write. A corrupt file throws (`CorruptJsonFileError`) AFTER being backed
 * up, so the mutating write never happens and the original bytes survive next to the file.
 */
export async function modifyJsonFile<T>(
  filePath: string,
  mutate: (current: T | null) => T | Promise<T>,
  validate?: (value: unknown) => T,
): Promise<T> {
  return withFileLock(filePath, async () => {
    const current = readJsonFileSync(filePath, validate);
    const next = await mutate(current);
    writeJsonFileSync(filePath, next);
    return next;
  });
}

export function modifyJsonFileSync<T>(
  filePath: string,
  mutate: (current: T | null) => T,
  validate?: (value: unknown) => T,
): T {
  return withFileLockSync(filePath, () => {
    const current = readJsonFileSync(filePath, validate);
    const next = mutate(current);
    writeJsonFileSync(filePath, next);
    return next;
  });
}
