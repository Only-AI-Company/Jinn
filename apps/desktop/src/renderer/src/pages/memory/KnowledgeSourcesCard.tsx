import { ArchiveRestore, ChevronDown, ChevronRight, FolderOpen, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Button } from "@/components/ui/button";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import { useAppStore } from "@/store/useAppStore";

type Status = Awaited<ReturnType<NonNullable<ReturnType<typeof getJinnApi>>["memory"]["knowledgeStatus"]>>;
type ArchivedResult = Awaited<ReturnType<NonNullable<ReturnType<typeof getJinnApi>>["memory"]["listArchivedKnowledge"]>>;
const EMPTY: readonly string[] = [];

export function KnowledgeSourcesCard() {
  const roots = useAppStore(s => s.config?.knowledgeRoots ?? EMPTY);
  const updateConfig = useAppStore(s => s.updateConfig);
  const [status, setStatus] = useState<Status | null>(null);
  const [archived, setArchived] = useState<ArchivedResult | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [restoringPath, setRestoringPath] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    const api = getJinnApi();
    setStatus(null); setError("");
    void api?.memory.knowledgeStatus().then(value => {
      if (current) setStatus(value);
    }).catch(err => { if (current) setError(ipcErrorMessage(err)); });
    void api?.memory.listArchivedKnowledge?.().then(value => {
      if (current) setArchived(value);
    }).catch(() => { if (current) setArchived(null); });
    return () => { current = false; };
  }, [roots, revision]);
  async function change(remove?: string) {
    setBusy(true);
    try {
      const picked = remove ? null : await getJinnApi()?.settings.pickDirectory();
      const latest = useAppStore.getState().config?.knowledgeRoots ?? EMPTY;
      if (remove) await updateConfig({knowledgeRoots: latest.filter(root => root !== remove)});
      else if (picked && !latest.includes(picked)) await updateConfig({knowledgeRoots: [...latest, picked]});
    } catch (err) { toast.error(ipcErrorMessage(err)); }
    finally { setBusy(false); }
  }
  async function restoreArchived(archivePath: string) {
    const api = getJinnApi();
    if (!api?.memory.restoreArchivedKnowledge || restoringPath) return;
    setRestoringPath(archivePath);
    try {
      const restored = await api.memory.restoreArchivedKnowledge({ archivePath });
      toast.success(`已恢复知识文档「${restored.title}」`);
      setRevision((v) => v + 1);
    } catch (err) {
      toast.error(ipcErrorMessage(err) || "恢复知识文档失败，原归档文件未改动。");
    } finally {
      setRestoringPath(null);
    }
  }
  return (
    <section className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold tracking-tight">原始知识目录</h2>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" className="h-7.5 rounded-full px-2.5 text-xs" title="刷新知识来源" onClick={() => setRevision(v => v+1)}><RefreshCw className="size-3.5" /></Button>
          <Button size="sm" variant="ghost" className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium hover:bg-background" disabled={busy || roots.length >= 16} onClick={() => void change()}><FolderOpen className="size-3.5" />添加目录</Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">检索、写入、无损导入与归档登记目录中的知识文档（支持 Markdown、文本、配置、PDF 与 Office 文档）；移除目录不会删除本地原文。</p>
      {error ? (
        <ErrorBanner
          whatHappened={`检查知识来源失败：${error}`}
          whatToDo="点击「重试」重新扫描已登记目录。"
          whatIsSafe="已登记的目录列表与本地原文均未改动。"
          onRetry={() => setRevision((v) => v + 1)}
        />
      ) : status ? (
        <p className={status.complete ? "text-xs text-muted-foreground" : "text-xs text-warning"}>
          {status.configuredRoots} 个目录 · {status.total} 份可识别文档 · {status.complete ? "目录扫描完成" : "扫描不完整"}
          {status.omitted > 0 ? ` · 跳过 ${status.omitted} 项` : ""}
        </p>
      ) : <p className="text-xs text-muted-foreground">检查知识来源中…</p>}
      {roots.length === 0 ? <p className="text-xs text-muted-foreground">尚未登记知识目录</p> : roots.map(path => (
        <div key={path} className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="text-xs break-all">{path}</span>
            {status?.unavailableRoots.includes(path) && <p className="text-xs text-warning">目录不可读或范围过宽</p>}
          </div>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void change(path)}>移除</Button>
        </div>
      ))}
      {archived && archived.total > 0 && (
        <div className="border-t border-border/60 pt-2.5">
          <button
            type="button"
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowArchived((v) => !v)}
          >
            {showArchived ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            已归档文档（{archived.total}）
          </button>
          {showArchived && (
            <ul className="mt-2 space-y-1.5">
              {archived.items.map((item) => (
                <li key={item.archivePath} className="flex items-center justify-between gap-2 rounded-xl bg-background/70 px-3 py-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-foreground">{item.originalRelativePath}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      归档于 {item.archivedAt.slice(0, 19).replace("T", " ")}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-7 shrink-0 rounded-full px-2.5 text-xs"
                    disabled={restoringPath !== null}
                    onClick={() => void restoreArchived(item.archivePath)}
                  >
                    <ArchiveRestore className="size-3" />
                    {restoringPath === item.archivePath ? "恢复中…" : "恢复"}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
