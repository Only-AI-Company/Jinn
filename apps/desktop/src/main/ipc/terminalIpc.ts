import type { UserTerminalManager } from "../terminal/userTerminalManager";
import type { TrustedIpcHandle } from "./trustedHandle";

/** The interactive PTY terminal's one door from the renderer. */
export function registerTerminalIpcHandlers(terminalManager: UserTerminalManager, handle: TrustedIpcHandle): void {
  handle(
    "jinn:terminal:create",
    (_event, input: { cwd: string; cols?: number; rows?: number; title?: string }) => terminalManager.create(input),
  );
  handle("jinn:terminal:list", () => terminalManager.list());
  handle("jinn:terminal:write", (_event, sessionId: string, data: string) => {
    terminalManager.write(sessionId, data);
  });
  handle("jinn:terminal:resize", (_event, sessionId: string, cols: number, rows: number) => {
    terminalManager.resize(sessionId, cols, rows);
  });
  handle("jinn:terminal:close", (_event, sessionId: string) => terminalManager.close(sessionId));
  handle("jinn:terminal:getSnapshot", (_event, sessionId: string) => terminalManager.getSnapshot(sessionId));
  handle("jinn:terminal:getCleanTail", (_event, sessionId: string, maxLines?: number) =>
    terminalManager.getCleanTail(sessionId, maxLines),
  );
}
