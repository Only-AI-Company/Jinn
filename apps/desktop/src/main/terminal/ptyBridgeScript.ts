import { spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Self-contained POSIX PTY bridge executed via macOS built-in `python3`.
 *
 * Avoids native C++ ABI recompilation (`node-pty`) while delivering:
 *   - Real interactive PTY (`TERM=xterm-256color`) with exact `TIOCSWINSZ` resizing.
 *   - Optional kernel-level macOS Seatbelt wrapping (`JINN_SEATBELT_PROFILE`, stripped from child env).
 *   - Non-blocking full-write queues (zero short-write UTF-8/ANSI loss or stdin busy-spin deadlocks).
 *   - Accurate exit-code reaping (`waitpid(pid, 0)`) + full process-group teardown (`os.killpg`).
 */
export const PYTHON_PTY_BRIDGE = String.raw`
import base64, errno, fcntl, json, os, pty, select, signal, struct, sys, termios, time

shell = sys.argv[1] if len(sys.argv) > 1 else "/bin/zsh"
cols = max(20, int(sys.argv[2])) if len(sys.argv) > 2 else 100
rows = max(8, int(sys.argv[3])) if len(sys.argv) > 3 else 30

seatbelt_profile = os.environ.pop("JINN_SEATBELT_PROFILE", "")
initial_command = os.environ.pop("JINN_PTY_COMMAND", "")

master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

pid = os.fork()
if pid == 0:
    try:
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        if slave_fd > 2:
            os.close(slave_fd)
        os.close(master_fd)
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        env.setdefault("LANG", "en_US.UTF-8")
        if seatbelt_profile:
            shell_args = [shell, "-c", initial_command] if initial_command else [shell, "-i"]
            os.execvpe("/usr/bin/sandbox-exec", ["/usr/bin/sandbox-exec", "-p", seatbelt_profile, *shell_args], env)
        else:
            shell_args = [shell, "-lc", initial_command] if initial_command else [shell, "-l"]
            os.execvpe(shell, shell_args, env)
    except Exception as exc:
        try:
            os.write(2, f"[pty-exec-failed] {exc}\n".encode("utf-8", "replace"))
        except Exception:
            pass
        os._exit(127)

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
os.set_blocking(master_fd, False)
os.set_blocking(stdin_fd, False)

stdin_buf = b""
pty_write_buf = bytearray()
exit_code = None

def write_all_stdout(data):
    view = memoryview(data)
    while view:
        try:
            written = os.write(stdout_fd, view)
            if written <= 0:
                break
            view = view[written:]
        except BlockingIOError:
            select.select([], [stdout_fd], [], 0.05)
        except OSError:
            break

def flush_pty_write():
    while pty_write_buf:
        try:
            written = os.write(master_fd, pty_write_buf)
            if written <= 0:
                break
            del pty_write_buf[:written]
        except BlockingIOError:
            break
        except OSError:
            pty_write_buf.clear()
            break

def handle_control_line(raw_line):
    if not raw_line:
        return
    try:
        msg = json.loads(raw_line.decode("utf-8"))
    except Exception:
        return
    kind = msg.get("t")
    if kind == "i":
        data = base64.b64decode(msg.get("d", ""))
        if data:
            pty_write_buf.extend(data)
            flush_pty_write()
    elif kind == "r":
        c = max(20, int(msg.get("c", 100)))
        r = max(8, int(msg.get("r", 30)))
        try:
            fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
            os.killpg(pid, signal.SIGWINCH)
        except Exception:
            pass

def reap_child(blocking=False):
    global exit_code
    if exit_code is not None:
        return True
    try:
        wpid, status = os.waitpid(pid, 0 if blocking else os.WNOHANG)
        if wpid == pid:
            if os.WIFEXITED(status):
                exit_code = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                exit_code = 128 + os.WTERMSIG(status)
            else:
                exit_code = 1
            return True
        return False
    except ChildProcessError:
        if exit_code is None:
            exit_code = 0
        return True

terminating = False
stop_requested = False

def terminate_child():
    global terminating
    if terminating:
        return
    terminating = True
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sig)
        except Exception:
            pass
    deadline = time.monotonic() + 0.25
    while time.monotonic() < deadline:
        if reap_child(False):
            break
        time.sleep(0.02)
    # Always SIGKILL the whole process group even if leader already exited (reaps orphaned grandchildren).
    try:
        os.killpg(pid, signal.SIGKILL)
    except Exception:
        pass
    try:
        os.kill(pid, signal.SIGKILL)
    except Exception:
        pass
    reap_child(True)

def on_signal(_signum, _frame):
    global stop_requested
    stop_requested = True

signal.signal(signal.SIGTERM, on_signal)
signal.signal(signal.SIGINT, on_signal)

running = True
while running and not stop_requested:
    read_fds = [master_fd]
    if stdin_fd is not None:
        read_fds.append(stdin_fd)
    write_fds = [master_fd] if pty_write_buf else []
    try:
        ready_r, ready_w, _ = select.select(read_fds, write_fds, [], 0.1)
    except InterruptedError:
        continue

    if stop_requested:
        break

    if master_fd in ready_w:
        flush_pty_write()

    if master_fd in ready_r:
        try:
            chunk = os.read(master_fd, 16384)
            if not chunk:
                running = False
            else:
                write_all_stdout(chunk)
        except BlockingIOError:
            pass
        except OSError as exc:
            if exc.errno in (errno.EIO, errno.EBADF):
                running = False

    if stdin_fd is not None and stdin_fd in ready_r:
        try:
            incoming = os.read(stdin_fd, 16384)
            if not incoming:
                stdin_fd = None
                stop_requested = True
                running = False
            else:
                stdin_buf += incoming
                while b"\n" in stdin_buf:
                    line, stdin_buf = stdin_buf.split(b"\n", 1)
                    handle_control_line(line)
        except BlockingIOError:
            pass
        except OSError:
            stdin_fd = None

    if reap_child(False):
        running = False

if stop_requested:
    terminate_child()
    try:
        os.close(master_fd)
    except OSError:
        pass
    sys.exit(exit_code if exit_code is not None else 143)

# Drain any remaining bytes from master_fd before exiting.
drain_deadline = time.monotonic() + 0.25
while time.monotonic() < drain_deadline:
    try:
        r, _, _ = select.select([master_fd], [], [], 0.03)
        if not r:
            break
        chunk = os.read(master_fd, 16384)
        if not chunk:
            break
        write_all_stdout(chunk)
    except BlockingIOError:
        continue
    except OSError:
        break

# Reap child synchronously if master_fd hit EIO slightly before waitpid settled.
if exit_code is None:
    reap_deadline = time.monotonic() + 1.0
    while time.monotonic() < reap_deadline:
        if reap_child(False):
            break
        time.sleep(0.02)
    if exit_code is None:
        terminate_child()

try:
    os.close(master_fd)
except OSError:
    pass
sys.exit(exit_code if exit_code is not None else 0)
`;

export function resolveDefaultShell(): string {
  const candidates = [process.env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"].filter(
    (item): item is string => Boolean(item && item.trim()),
  );
  return candidates.find((candidate) => existsSync(candidate)) ?? "/bin/sh";
}

/** Pins a POSIX shell for Agent-managed sandboxed commands so fish/nu user shells never break scripts. */
export function resolveAgentPosixShell(): string {
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

/** A child has finished once either its exit code or its terminating signal is set; `killed` only means a signal was sent. */
export function processExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

let cachedPythonBinary: string | null = null;

export function resolvePythonBinary(): string {
  if (cachedPythonBinary) return cachedPythonBinary;
  const candidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3", "python3"];
  for (const candidate of candidates) {
    if (candidate !== "python3" && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "import pty"], { timeout: 2_000, stdio: "ignore" });
    if (probe.status === 0) {
      cachedPythonBinary = candidate;
      return candidate;
    }
  }
  throw new Error(
    "无法启动内置终端：本机未检测到可用的 python3（macOS 首次使用时 /usr/bin/python3 可能仅为占位程序）。请在系统终端运行 `xcode-select --install` 或通过 Homebrew 安装 python3 后重试；你的项目文件与对话记录均安全未受影响。",
  );
}
