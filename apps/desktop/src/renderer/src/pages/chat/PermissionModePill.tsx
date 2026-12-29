import { Check, ChevronDown, ChevronRight, Settings2, ShieldCheck, Zap } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import type { ConversationPermissionPreset, ConversationPermissionView, FileWriteAccess, PermissionPolicy } from "@shared/domain";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { cn } from "@/lib/cn";
import { useOverlayGuard } from "@/store/overlayRegistry";

const PANEL_WIDTH = 320;
const EDGE = 10;
const GAP = 8;

function presetOf(policy: PermissionPolicy): "default" | "full" | "custom" {
  // "完全访问" is the full preset: skip mode + full local execution. An orthogonal combo
  // (full local execution under auto/manual mode) is its own thing — labelling it "完全访问"
  // would claim "免常规审批", which is false under manual mode (S1 review I-8).
  if (policy.mode === "skip" && policy.localExecution === "full" && policy.fileWriteAccess?.mode === "full") return "full";
  if (policy.mode === "auto" && policy.localExecution === "sandboxed" && policy.fileWriteAccess?.mode === "full") return "default";
  return "custom";
}

export interface PermissionModePillProps {
  readonly threadId: string;
  readonly className?: string;
}

export function PermissionModePill({ threadId, className }: PermissionModePillProps): ReactElement {
  const [view, setView] = useState<ConversationPermissionView | null>(null);
  const [global, setGlobal] = useState<PermissionPolicy | null>(null);
  const [readError, setReadError] = useState(false);
  const [open, setOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [confirm, setConfirm] = useState<"conversation" | "global" | "files" | "localExec" | null>(null);
  const [busy, setBusy] = useState(false);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useOverlayGuard(open);

  const close = useCallback(() => {
    setOpen(false);
    setPos(null);
    setAdvanced(false);
    setConfirm(null);
  }, []);

  useEffect(() => {
    const api = getJinnApi();
    let alive = true;
    if (!api) { setReadError(true); return; }
    void Promise.all([api.approvals.getConversationPermission(threadId), api.approvals.getPermissionPolicy()])
      .then(([next, defaults]) => { if (alive) { setView(next); setGlobal(defaults); setReadError(false); } })
      .catch(() => { if (alive) setReadError(true); });
    return () => { alive = false; };
  }, [threadId, open]);

  useEffect(() => {
    if (!open) return;
    const sync = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      const width = Math.min(PANEL_WIDTH, Math.max(220, window.innerWidth - EDGE * 2));
      setPos({ left: Math.max(EDGE, Math.min(rect.left, window.innerWidth - EDGE - width)), bottom: Math.max(EDGE, window.innerHeight - rect.top + GAP) });
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !triggerRef.current?.contains(target) && !panelRef.current?.contains(target)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const select = async (preset: ConversationPermissionPreset) => {
    const api = getJinnApi();
    if (!api || !view || busy || readError) return;
    setBusy(true);
    try {
      const next = await api.approvals.setConversationPermission(threadId, preset);
      setView(next);
      close();
      toast.success("当前对话权限已更新，下一轮执行生效。");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "权限更新失败");
    } finally { setBusy(false); }
  };

  const updateGlobal = async (patch: Partial<Omit<PermissionPolicy, "schemaVersion">>) => {
    const api = getJinnApi();
    if (!api || !global || busy || readError) return;
    setBusy(true);
    try {
      const next = await api.approvals.updatePermissionPolicy(patch);
      setGlobal(next);
      setView(await api.approvals.getConversationPermission(threadId));
      setConfirm(null);
      toast.success("全局默认已更新，各对话的独立授权已清除；下一轮生效。");
    } catch (err) { toast.error(err instanceof Error ? err.message : "权限更新失败"); }
    finally { setBusy(false); }
  };

  const addDirectory = async () => {
    const api = getJinnApi();
    if (!api || !global || busy || readError) return;
    try {
      const path = await api.settings.pickDirectory();
      if (!path) return;
      const latest = await api.approvals.getPermissionPolicy();
      if (JSON.stringify(latest.fileWriteAccess) !== JSON.stringify(global.fileWriteAccess)) {
        toast.warning("文件权限已变化，请重新检查。");
        return;
      }
      const roots = latest.fileWriteAccess?.mode === "directories" ? latest.fileWriteAccess.roots : [];
      await updateGlobal({ fileWriteAccess: { mode: "directories", roots: [...new Set([...roots, path])] } });
    } catch (err) { toast.error(err instanceof Error ? err.message : "目录选择失败"); }
  };

  const current = view ? presetOf(view.policy) : null;
  const modeLabel = readError ? "读取失败" : current === "full" ? "完全访问" : current === "default" ? "默认权限" : current === "custom" ? "自定义权限" : "读取中";
  const access: FileWriteAccess = global?.fileWriteAccess ?? { mode: "context" };
  const disabled = busy || !view || !global || readError;
  const rowClass = "flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left hover:bg-accent/60 disabled:opacity-50";
  const smallRow = "flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs hover:bg-accent/60 disabled:opacity-50";

  return <>
    <Button ref={triggerRef} type="button" variant="ghost" size="xs" disabled={busy}
      aria-haspopup="menu" aria-expanded={open} aria-label={`权限模式：${modeLabel}`}
      title={`权限模式：${modeLabel}（${view?.preset === "inherit" ? "全局默认" : "当前对话"}）`}
      onClick={() => open ? close() : setOpen(true)} className={cn(className, "gap-1")}>
      {current === "full"
        ? <Zap className="size-3.5 text-warning" />
        : <ShieldCheck className="size-3.5" />}
      <span className={current === "full" ? "text-warning" : undefined}>{modeLabel}</span>
    </Button>
    {open && pos && createPortal(<div ref={panelRef} role="menu" aria-label="选择权限模式"
      style={{ left: pos.left, bottom: pos.bottom, width: Math.min(PANEL_WIDTH, window.innerWidth - EDGE * 2), maxHeight: Math.max(160, window.innerHeight - pos.bottom - EDGE) }}
      className="fixed z-[140] overflow-y-auto rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-raised">
      <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">当前对话 · {view?.preset === "inherit" ? "继承全局默认" : "对当前对话持续有效，直到改回或全局权限变更"}</div>
      {readError && <p className="px-2 py-1 text-xs text-warning">权限读取失败，请重新打开菜单。</p>}
      <button type="button" role="menuitemradio" aria-checked={current === "default"} disabled={disabled}
        className={cn(rowClass, current === "default" && "bg-accent")} onClick={() => void select("default")}>
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
        <span className="min-w-0 flex-1"><span className="block text-xs font-medium">默认权限</span><span className="block text-[11px] text-muted-foreground">跨项目普通文件读写；保留沙箱，必要时审批。</span></span>
        {current === "default" && <Check className="size-3.5 text-primary" />}
      </button>
      <button type="button" role="menuitemradio" aria-checked={current === "full"} disabled={disabled || !view?.canFullAccess}
        className={cn(rowClass, current === "full" && "bg-accent")} onClick={() => current !== "full" && setConfirm("conversation")}>
        <Zap className="mt-0.5 size-4 shrink-0 text-warning" />
        <span className="min-w-0 flex-1"><span className="block text-xs font-medium">完全访问 · Full Access</span><span className="block text-[11px] text-muted-foreground">{view?.canFullAccess === false ? "仅主 Agent 对话可用。" : "本地命令无 Jinn 文件沙箱，免常规审批。"}</span></span>
        {current === "full" && <Check className="size-3.5 text-primary" />}
      </button>
      {confirm === "conversation" && <div className="mx-2 space-y-2 rounded-lg border border-warning/50 p-2 text-xs">
        <p>命令拥有当前系统用户权限，可能读取私人文件、修改配置、删除数据或向网络发送数据。无法保证无沙箱命令不泄露凭据。系统和服务自身授权仍有效；第三方 MCP 与委派伙伴不自动扩大权限。</p>
        <p>对当前对话持续有效，应用重启后仍保留，直到改回全局默认或全局权限变更。切换模式时停止对应完全访问终端；已启动的独立进程或命令可能需要手动停止。</p>
        <div className="flex gap-2"><Button size="xs" disabled={disabled} onClick={() => void select("full")}>确认完全访问</Button><Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>取消</Button></div>
      </div>}
      {view && view.preset !== "inherit" && <button type="button" className={smallRow} disabled={disabled} onClick={() => void select("inherit")}>恢复全局默认</button>}
      {current === "custom" && <p className="px-2 py-1 text-[11px] text-muted-foreground">当前为原有自定义配置，未自动扩大权限。</p>}
      <div className="mt-1 border-t border-border pt-1">
        <button type="button" aria-expanded={advanced} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-xs hover:bg-accent/60" onClick={() => { setAdvanced(v => !v); setConfirm(null); }}>
          <Settings2 className="size-3.5" /><span className="flex-1 text-left">高级权限设置</span>{advanced ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button>
        {advanced && <div className="space-y-1 px-2 pb-2">
          <p className="text-[11px] text-muted-foreground">全局默认 · 修改会清除各对话的独立授权，恢复为继承全局</p>
          <button type="button" role="menuitemradio" aria-checked={global ? presetOf(global) === "default" : false} className={smallRow} disabled={disabled}
            onClick={() => void updateGlobal({ mode: "auto", fileWriteAccess: { mode: "full" }, localExecution: "sandboxed" })}>全局默认权限</button>
          {/* 全局完全访问 = 完整预设（skip + 全机文件 + 本机执行），高亮按 presetOf 判定而非单轴。 */}
          <button type="button" role="menuitemradio" aria-checked={global ? presetOf(global) === "full" : false} className={smallRow} disabled={disabled}
            onClick={() => setConfirm("global")}>全局完全访问</button>
          {confirm === "global" && <div className="space-y-2 rounded-lg border border-warning/50 p-2 text-xs">
            <p>所有主 Agent 对话将默认使用系统用户权限，无 Jinn 文件沙箱，可能读取私人文件、泄露凭据或造成数据丢失。持续有效直至撤销；不自动授权外部 MCP 和后台伙伴。</p>
            <div className="flex gap-2"><Button size="xs" disabled={disabled} onClick={() => void updateGlobal({ mode: "skip", fileWriteAccess: { mode: "full" }, localExecution: "full" })}>确认全局完全访问</Button><Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>取消</Button></div>
          </div>}
          {/* 审批策略与本机执行正交（S1）：高亮只看 mode 本身，正交组合下当前模式照常点亮。 */}
          <p className="pt-2 text-[11px] text-muted-foreground">自定义审批策略</p>
          {(["auto", "manual", "skip"] as const).map(mode => <button type="button" key={mode} role="menuitemradio"
            aria-checked={global?.mode === mode} className={smallRow} disabled={disabled}
            onClick={() => void updateGlobal({ mode })}>
            {mode === "auto" ? "自动审批策略" : mode === "manual" ? "手动确认" : "免打扰"}
            {global?.mode === mode && <Check className="size-3 text-primary" />}
          </button>)}
          <p className="pt-2 text-[11px] text-muted-foreground">本机完全执行（独立于上面的审批策略）</p>
          {/* 不经确认不得进入无沙箱执行；开启需要全机文件写入授权（sanitize 会静默把组合降回 sandboxed）。 */}
          <button type="button" role="menuitemradio" aria-checked={global?.localExecution === "full"} className={smallRow}
            disabled={disabled || (global?.localExecution !== "full" && access.mode !== "full")}
            onClick={() => global?.localExecution === "full" ? void updateGlobal({ localExecution: "sandboxed" }) : setConfirm("localExec")}>
            {global?.localExecution === "full"
              ? "已开启：本地命令无 Jinn 文件沙箱（点此关闭）"
              : access.mode !== "full" ? "需先授权全机普通文件写入" : "已关闭：本地命令走系统沙箱"}
          </button>
          {confirm === "localExec" && <div className="space-y-2 rounded-lg border border-warning/50 p-2 text-xs">
            <p>本地命令将以当前系统用户权限运行，无 Jinn 文件沙箱，可能读取私人文件、泄露凭据或造成数据丢失。各对话的审批策略（自动/手动/免打扰）保持不变，关闭方向随时可点回。</p>
            <div className="flex gap-2"><Button size="xs" disabled={disabled} onClick={() => void updateGlobal({ localExecution: "full" })}>确认本机完全执行</Button><Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>取消</Button></div>
          </div>}
          <p className="pt-2 text-[11px] text-muted-foreground">普通文件写入范围</p>
          {([["context", "兼容现有项目授权"], ["directories", "指定目录"], ["full", "全机普通文件"]] as const).map(([mode, label]) => <button key={mode} type="button" role="menuitemradio"
            aria-checked={access.mode === mode} className={smallRow} disabled={disabled}
            onClick={() => mode === "full" ? setConfirm("files") : void updateGlobal({ fileWriteAccess: mode === "context" ? { mode: "context" } : { mode: "directories", roots: [] } })}>
            {label}{access.mode === mode && <Check className="size-3 text-primary" />}
          </button>)}
          {access.mode === "directories" && <div className="space-y-1">
            {access.roots.map(path => <div key={path} className="flex items-center gap-1 text-[11px]"><span className="min-w-0 flex-1 break-all">{path}</span><button type="button" disabled={disabled} onClick={() => void updateGlobal({ fileWriteAccess: { mode: "directories", roots: access.roots.filter(root => root !== path) } })}>移除</button></div>)}
            {!access.roots.length && <p className="text-[11px] text-muted-foreground">未授权持久目录，仅临时空间可写。</p>}
            <Button size="xs" variant="outline" disabled={disabled} onClick={() => void addDirectory()}>添加授权目录</Button>
          </div>}
          {confirm === "files" && <div className="space-y-2 rounded-lg border border-border p-2 text-xs"><p>允许跨项目普通文件写入。注意：本机完全执行开启时，本地命令不经 Jinn 沙箱，不受此范围约束。</p><div className="flex gap-2"><Button size="xs" disabled={disabled} onClick={() => void updateGlobal({ fileWriteAccess: { mode: "full" } })}>确认全机文件授权</Button><Button size="xs" variant="ghost" onClick={() => setConfirm(null)}>取消</Button></div></div>}
          <p className="text-[11px] text-muted-foreground">已启动的独立进程不会自动改变权限；收窄时请停止它们。</p>
        </div>}
      </div>
    </div>, document.body)}
  </>;
}
