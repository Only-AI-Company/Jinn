import { Check, Play, Terminal } from "lucide-react";
import { isValidElement, useState, type ReactElement, type ReactNode } from "react";
import { toast } from "sonner";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useAppStore } from "@/store/useAppStore";

const SHELL_LANG_RE = /\blanguage-(?:bash|sh|zsh|shell)\b/i;

const DANGEROUS_PATTERNS: readonly RegExp[] = [
  /\brm\s+-[^\n]*r[^\n]*f\b|\brm\s+-[^\n]*f[^\n]*r\b/i,
  /\bsudo\b/i,
  /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z)?sh\b/i,
  /\b(?:mkfs|dd\s+if=|shutdown|reboot|diskutil\s+erase)\b/i,
  /\bchmod\s+-R\s+777\b/i,
];

/** Extracts raw command text when a `<pre>` wraps a fenced shell code block (`bash`/`sh`/`zsh`/`shell`). */
export function extractShellBlock(children: ReactNode): string | null {
  if (!isValidElement(children)) return null;
  const props = children.props as { readonly className?: unknown; readonly children?: unknown };
  const className = typeof props.className === "string" ? props.className : "";
  if (!SHELL_LANG_RE.test(className)) return null;
  const raw = typeof props.children === "string" ? props.children : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Flags destructive or privileged commands so they are never auto-executed on click. */
export function isDangerousShellCommand(command: string): boolean {
  return DANGEROUS_PATTERNS.some((pattern) => pattern.test(command));
}

export interface ShellCodeActionsProps {
  readonly code: string;
}

/**
 * Inline icon action mounted directly inside Streamdown's code-block action toolbar
 * (alongside Download and Copy). Opens or reuses the active thread's terminal and runs
 * normal commands immediately; dangerous/privileged commands are pasted without Enter.
 */
export function ShellCodeActions({ code }: ShellCodeActionsProps): ReactElement {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const dangerous = isDangerousShellCommand(code);

  const handleClick = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || busy) return;
    setBusy(true);
    try {
      const state = useAppStore.getState();
      const existing = state.workbenchTabs.find(
        (tab) =>
          tab.kind === "terminal" &&
          tab.terminalOwner !== "agent" &&
          tab.terminalStatus !== "exited" &&
          Boolean(tab.terminalSessionId),
      );

      let sessionId = existing?.terminalSessionId ?? null;
      if (existing && sessionId) {
        state.setWorkbenchOpen(true);
        state.setActiveWorkbenchTab(existing.id);
      } else {
        const activeThread = state.threads.find((t) => t.id === state.activeThreadId);
        let cwd = activeThread?.workspacePath ?? null;
        if (!cwd) {
          cwd = await api.settings.pickDirectory();
          if (!cwd) return;
        }
        const created = await state.openTerminalTab(cwd);
        sessionId = created?.terminalSessionId ?? null;
        if (!sessionId) {
          toast.error("没能打开终端，请重试。");
          return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }

      const execute = !dangerous;
      await api.terminal.write(sessionId, execute ? `${code}\r` : code);
      if (dangerous) {
        toast.info("含高危/提权指令：已填入终端，请核对后手动回车执行。");
      }
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "发送到终端失败，请重试。");
    } finally {
      setBusy(false);
    }
  };

  const label = dangerous ? "含高危指令：仅填入终端手动确认" : "在终端运行";

  return (
    <button
      type="button"
      disabled={busy}
      aria-label={label}
      title={label}
      onClick={() => void handleClick()}
      className={cn(
        "order-first cursor-pointer p-1 transition-all disabled:cursor-not-allowed disabled:opacity-50",
        done
          ? "text-success"
          : dangerous
            ? "text-warning hover:text-warning/80"
            : "text-muted-foreground hover:text-foreground",
      )}
    >
      {done ? (
        <Check className="size-3.5" />
      ) : dangerous ? (
        <Terminal className="size-3.5" />
      ) : (
        <Play className="size-3.5" />
      )}
    </button>
  );
}
