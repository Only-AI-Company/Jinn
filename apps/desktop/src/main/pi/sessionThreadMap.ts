import { WORKER_READ_GRANT_CLASSES, workerReadGrantClassOf, type WorkerReadGrant } from "./toolPolicy";

/** What a built session is allowed to read of the person's private prompt context. */
export interface SessionContextAccess {
  readonly privateDataBlocked?: boolean;
  readonly role: "boss" | "worker";
  readonly interactive: boolean;
  readonly canReadPromptContext: boolean;
  readonly skillPaths?: () => readonly string[];
  readonly isToolAllowed?: (name: string) => boolean;
  readonly fullLocalExecution?: boolean;
  readonly permissionRevision?: string;
  /** D2: worker 只读背景授权类（缺省全开）；仅对 pi-session worker 生效。 */
  readonly workerReadGrants?: readonly WorkerReadGrant[];
}

/**
 * Which thread a Pi session belongs to, both ways a hook can name it: by Pi session id and by session
 * file. Extensions never see a Pi id where a thread id belongs, and every approval, audit row and
 * event a session produces is attributed to its thread through this.
 */
export class SessionThreadMap {
  private readonly bySessionId = new Map<string, string>();
  private readonly bySessionFile = new Map<string, string>();
  private readonly executionRoots = new Map<string, readonly string[]>();
  private readonly fullLocalSessions = new Map<string, string>();
  private readonly interactiveSessions = new Set<string>();
  private readonly delegatedWorkerSessions = new Set<string>();
  private readonly skillPaths = new Map<string, () => readonly string[]>();
  private readonly sessionToolAccess = new Map<string, (name: string) => boolean>();
  private readonly ownerToolAccess = new Map<string, (name: string) => boolean>();
  private readonly contextAccessBySessionId = new Map<string, boolean>();
  private readonly contextSessionByFile = new Map<string, string>();

  register(
    sessionId: string,
    threadId: string,
    sessionFile?: string | null,
    roots?: readonly string[],
    access?: SessionContextAccess,
  ): void {
    if (sessionId && roots) this.executionRoots.set(sessionId, [...roots]);
    if (sessionId && access) {
      this.skillPaths.delete(sessionId);
      if (access.skillPaths) this.skillPaths.set(sessionId, access.skillPaths);
      if (!access.privateDataBlocked && access.fullLocalExecution === true && access.permissionRevision !== undefined) this.fullLocalSessions.set(sessionId, access.permissionRevision);
      else this.fullLocalSessions.delete(sessionId);
      if (!access.privateDataBlocked && access.interactive) this.interactiveSessions.add(sessionId);
      else this.interactiveSessions.delete(sessionId);
      if (access.privateDataBlocked || (access.role === "worker" && !access.interactive)) this.delegatedWorkerSessions.add(sessionId);
      else this.delegatedWorkerSessions.delete(sessionId);
      if (access.isToolAllowed) this.sessionToolAccess.set(sessionId, access.isToolAllowed);
      else this.sessionToolAccess.delete(sessionId);
      if (access.privateDataBlocked) this.ownerToolAccess.delete(sessionId);
      else if ((access.role === "boss" || access.interactive) && access.isToolAllowed) this.ownerToolAccess.set(sessionId, access.isToolAllowed);
      else if (access.role === "worker" && access.isToolAllowed) {
        // D2 只读背景放行（仅 pi-session worker）：ownerToolAccess = 只读白名单类 ∩ 会话工具判权
        // （Owner 修正——伙伴 allowedTools 白名单没放行的工具，桥接层同样不放）。写类与管理类
        // 不在白名单类里，worker 恒 false。
        const grants = access.workerReadGrants ?? WORKER_READ_GRANT_CLASSES;
        const judge = access.isToolAllowed;
        this.ownerToolAccess.set(sessionId, (name: string) => {
          const cls = workerReadGrantClassOf(name);
          return cls !== null && grants.includes(cls) && judge(name);
        });
      } else this.ownerToolAccess.delete(sessionId);
    }
    if (sessionId) this.bySessionId.set(sessionId, threadId);
    if (sessionFile) this.bySessionFile.set(sessionFile, threadId);
    if (sessionId && access) this.contextAccessBySessionId.set(sessionId, !access.privateDataBlocked && access.canReadPromptContext);
    if (sessionFile && sessionId && access) this.contextSessionByFile.set(sessionFile, sessionId);
  }

  rootsFor(sessionId: string): readonly string[] | undefined {
    return this.executionRoots.get(sessionId);
  }

  hasFullLocalExecution(sessionId: string, revision: string): boolean {
    return this.fullLocalSessions.get(sessionId) === revision;
  }

  isInteractive(sessionId: string): boolean {
    return this.interactiveSessions.has(sessionId);
  }

  /** True for delegated background worker sessions (kept even after retirement for late tool calls). */
  isDelegatedWorker(sessionId: string): boolean {
    return this.delegatedWorkerSessions.has(sessionId);
  }

  forgetRoots(sessionId: string): void {
    this.fullLocalSessions.delete(sessionId);
    this.interactiveSessions.delete(sessionId);
    this.sessionToolAccess.delete(sessionId);
    this.ownerToolAccess.delete(sessionId);
    this.contextAccessBySessionId.set(sessionId, false);
    this.skillPaths.delete(sessionId);
    // Keep a tombstone for a retired Pi session: late tool calls must not fall back to thread grants.
    if (this.executionRoots.has(sessionId)) this.executionRoots.set(sessionId, []);
  }

  offeredSkillPaths(sessionId: string): readonly string[] { return this.skillPaths.get(sessionId)?.() ?? []; }

  canUseOwnerTool(sessionId: string, toolName: string): boolean { return this.ownerToolAccess.get(sessionId)?.(toolName) === true; }

  /** Whether a registered Pi session (boss or worker) is allowed to call `toolName` under its session toolPolicy. */
  canUseTool(sessionId: string, toolName: string): boolean { return this.sessionToolAccess.get(sessionId)?.(toolName) === true; }

  /** True when `sessionId` was registered as a built Pi session (active or retired). */
  hasRegisteredSession(sessionId: string): boolean {
    return this.bySessionId.has(sessionId) || this.sessionToolAccess.has(sessionId) || this.ownerToolAccess.has(sessionId);
  }

  /** Whether this Pi session may read private prompt context; undefined for direct thread calls. */
  canReadPromptContext(sessionIdOrThreadId: string, sessionFile?: string | null): boolean | undefined {
    const id = this.contextAccessBySessionId.has(sessionIdOrThreadId)
      ? sessionIdOrThreadId : sessionFile && this.contextSessionByFile.get(sessionFile);
    if (!id) return undefined;
    const allowed = this.ownerToolAccess.get(id);
    return allowed ? allowed("memory_read") || allowed("memory_search") : this.contextAccessBySessionId.get(id);
  }

  /** The thread for a Pi session id or file; anything else is already a thread id and comes back as is. */
  resolve(sessionIdOrThreadId: string, sessionFile?: string | null): string {
    if (sessionIdOrThreadId && this.bySessionId.has(sessionIdOrThreadId)) {
      return this.bySessionId.get(sessionIdOrThreadId)!;
    }
    if (sessionFile && this.bySessionFile.has(sessionFile)) {
      return this.bySessionFile.get(sessionFile)!;
    }
    return sessionIdOrThreadId;
  }

  /** The thread id registered for a Pi session id, or undefined when none is known. */
  threadIdFor(sessionId: string): string | undefined {
    return this.bySessionId.get(sessionId);
  }
}
