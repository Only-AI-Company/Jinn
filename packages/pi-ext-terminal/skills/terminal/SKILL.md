---
name: jinn-terminal
description: Run and inspect persistent managed PTY terminals (dev servers, watchers, interactive CLIs) mirrored live in Jinn's Workbench, following the session's effective local execution policy and paired seamlessly with browser verification.
---

# Jinn Managed Terminal Operating Guide (`@jinn/pi-ext-terminal`)

> **Deferred loading**: `terminal_*` tools are deferred by default — call `tool_search` for `terminal_` first before invoking them.

Jinn separates **one-shot commands** from **persistent/interactive terminal processes**:

1. **Quick one-shot commands** (`git status`, `rg`, `pnpm test`, `pnpm build`, file scripts):
   - Always use Pi's native **`bash`** tool (faster, clean stdout/stderr exit code).
   - **NEVER** launch background daemons with `cmd &` inside `bash` — that leaks orphan processes and holds ports open.

2. **Long-running servers, watchers, and interactive CLIs** (`pnpm dev`, `vite`, `next dev`, `python3 -m http.server`, `pytest --watch`, REPLs):
   - Call **`terminal_start({ command, title })`** — runs in a managed PTY under the session's effective local execution policy (macOS Seatbelt sandbox by default, or unsandboxed only when the interactive main conversation has explicit Full Access) and appears live in the right-hand Workbench so the user can watch or intervene anytime.
   - Call **`terminal_wait({ terminalId, pattern, timeoutMs })`** to wait for the server's ready signal (e.g. `pattern: "Local:|http://127\\.0\\.0\\.1|listening"`).
   - Call **`terminal_read({ terminalId, lines })`** to inspect clean, ANSI-free output rendered by `@xterm/headless`.
   - Call **`terminal_write({ terminalId, data, pressEnter })`** to answer interactive prompts or send `"ctrl+c"`.
   - Always call **`terminal_stop({ terminalId })`** once verification is finished to terminate the entire process group and free the port.

3. **Terminal + Browser Verification Loop**:
   - Start local preview server with `terminal_start` → wait for port with `terminal_wait` → open `http://127.0.0.1:<port>` with `@jinn/pi-ext-browser` (`mcp__browser__browser_navigate` + `browser_snapshot` / `browser_take_screenshot`) → inspect server logs with `terminal_read` → clean up with `terminal_stop`.

4. **Security Boundaries**:
   - Managed terminals follow the session's effective local execution policy and authorized file scope (defaulting to macOS Seatbelt sandboxing). A bound Workspace directory is optional — unbound conversations run in their host-created temporary execution directory and may still access explicitly authorized directories.
   - Outward commands (`git push`, `npm publish`, `vercel deploy`, external `curl -X POST`) pause for user approval.
   - The user's personally opened Workbench terminals are private and outside the sandbox; if you need to inspect an error from the user's own terminal, ask them to click 「引用输出」 in that terminal pane.
