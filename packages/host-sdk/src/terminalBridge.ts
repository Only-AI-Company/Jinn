/**
 * Lean Terminal orchestration facet shared between Electron Main Host and `@jinn/pi-ext-terminal`.
 *
 * Strictly scoped to Agent-created Seatbelt-sandboxed PTY terminals (Decision 2026-12-06):
 * user-opened personal terminals are completely invisible and unwritable through this facet.
 */

export interface HostTerminalSessionView {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly command: string | null;
  readonly status: "running" | "exited";
  readonly exitCode: number | null;
  readonly sandboxed: boolean;
  readonly createdAt: string;
  /**
   * What is typed on the terminal's line and not run yet, as the host wrote it there. `null` when a
   * key the host cannot read changed the line (completion, erasing, a key of history): what is on
   * it is not known until Enter runs it. Absent when the host keeps no such line.
   */
  readonly pendingLine?: string | null;
}

export interface HostTerminalStartInput {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly command?: string;
  readonly title?: string;
  readonly cols?: number;
  readonly rows?: number;
}

export interface HostTerminalReadInput {
  readonly sessionId: string;
  readonly terminalId: string;
  readonly lines?: number;
}

export interface HostTerminalReadResult {
  readonly session: HostTerminalSessionView;
  readonly text: string;
  readonly totalLines: number;
  readonly truncated: boolean;
}

export interface HostTerminalWaitInput {
  readonly sessionId: string;
  readonly terminalId: string;
  readonly pattern?: string;
  readonly timeoutMs?: number;
}

export interface HostTerminalWaitResult {
  readonly session: HostTerminalSessionView;
  readonly matched: boolean;
  readonly reason: "matched" | "exited" | "timeout";
  readonly matchedLine?: string;
  readonly tail: string;
}

export interface HostTerminalWriteInput {
  readonly sessionId: string;
  readonly terminalId: string;
  readonly data: string;
  readonly pressEnter?: boolean;
}

export interface HostTerminalStopResult {
  readonly stopped: boolean;
  readonly exitCode: number | null;
}
