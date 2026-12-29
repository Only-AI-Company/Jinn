import { ArrowLeft, ArrowRight, FileText, Folder, Image as ImageIcon, Pencil, RefreshCw, Save, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { toast } from "sonner";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { SkillDeleteImpact, SkillDetailView as SkillDetailData, SkillResourceNode, SkillResourcePreview } from "@shared/skills";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { MarkdownContent } from "@/components/ui/markdown-content";
import { getJinnApi } from "@/lib/bridge";
import { findSkillOwner, type SkillOwnerRef } from "./skillSources";
import type { SkillEntry } from "./types";

interface SkillDetailViewProps {
  readonly skill: SkillEntry;
  readonly extensions: readonly ManagedExtensionInfo[];
  readonly onBack: () => void;
  readonly onOpenOwner: (id: string) => void;
  readonly onSkillsChanged: (next: readonly SkillEntry[]) => void;
}

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function ResourceTree({
  nodes,
  selectedPath,
  onOpen,
}: {
  readonly nodes: readonly SkillResourceNode[];
  readonly selectedPath: string | null;
  readonly onOpen: (node: SkillResourceNode) => void;
}): ReactElement {
  return (
    <ul className="space-y-0.5">
      {nodes.map((node) => {
        if (node.path === "SKILL.md") {
          return (
            <li key={node.path} className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-muted-foreground">
              <FileText className="size-3 shrink-0" />
              <span className="min-w-0 break-all font-mono">SKILL.md（当前正文）</span>
            </li>
          );
        }
        if (node.kind === "directory") {
          return (
            <li key={node.path}>
              <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-foreground">
                <Folder className="size-3 shrink-0 text-muted-foreground" />
                <span className="min-w-0 break-all font-mono">{node.name}</span>
              </div>
              {node.children && node.children.length > 0 && (
                <div className="ml-3 border-l border-border pl-1.5">
                  <ResourceTree nodes={node.children} selectedPath={selectedPath} onOpen={onOpen} />
                </div>
              )}
            </li>
          );
        }
        const blocked = node.link || node.secret;
        const reason = node.link ? "符号链接，不跟随" : node.secret ? "疑似凭据文件，不读取" : null;
        return (
          <li key={node.path}>
            <button
              type="button"
              disabled={blocked}
              aria-pressed={selectedPath === node.path}
              aria-label={`打开资源 ${node.path}`}
              onClick={() => onOpen(node)}
              className={
                blocked
                  ? "flex w-full items-start gap-1.5 rounded-md px-2 py-1 text-left text-[11px] text-muted-foreground opacity-70"
                  : `flex w-full items-start gap-1.5 rounded-md px-2 py-1 text-left text-[11px] transition-colors hover:bg-list-row-hover ${
                      selectedPath === node.path ? "bg-surface-recessed text-foreground" : "text-foreground"
                    }`
              }
            >
              {node.binary ? <ImageIcon className="mt-0.5 size-3 shrink-0" /> : <FileText className="mt-0.5 size-3 shrink-0" />}
              <span className="min-w-0 flex-1 break-all font-mono">{node.name}</span>
              <span className="shrink-0 text-muted-foreground">
                {reason ?? formatBytes(node.sizeBytes)}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Full-stage skill detail: metadata, complete Markdown/source view, resources, editing and deletion. */
export function SkillDetailView({
  skill,
  extensions,
  onBack,
  onOpenOwner,
  onSkillsChanged,
}: SkillDetailViewProps): ReactElement {
  const backRef = useRef<HTMLButtonElement>(null);
  const [detail, setDetail] = useState<SkillDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<"rendered" | "source">("rendered");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [resource, setResource] = useState<SkillResourcePreview | null>(null);
  const [resourcePath, setResourcePath] = useState<string | null>(null);
  const [resourceLoading, setResourceLoading] = useState(false);
  const [resourceError, setResourceError] = useState<string | null>(null);
  const [resourceAttempt, setResourceAttempt] = useState(0);
  const [resourceMode, setResourceMode] = useState<"rendered" | "source">("rendered");
  const [deleteImpact, setDeleteImpact] = useState<SkillDeleteImpact | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const loadDetail = useCallback(async (): Promise<void> => {
    const api = getJinnApi();
    if (!api) {
      setLoadError("应用接口不可用。");
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const next = await api.memory.getSkillDetail(skill.path);
      setDetail(next);
      setDraft((current) => (editing ? current : next.content));
    } catch (error) {
      setLoadError(errorText(error, "读取技能详情失败。"));
    } finally {
      setLoading(false);
    }
  }, [skill.path, editing]);

  useEffect(() => {
    setDetail(null);
    setEditing(false);
    setSaveError(null);
    setResource(null);
    setResourcePath(null);
    setResourceError(null);
    setDraft("");
    setMode("rendered");
    void loadDetail();
    // Reloading on path changes only; `loadDetail` also depends on editing, which must not refetch by itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skill.path, attempt]);

  useEffect(() => {
    backRef.current?.focus();
  }, [skill.path]);

  const owner = useMemo<SkillOwnerRef | null>(
    () => findSkillOwner(skill, extensions),
    [skill, extensions],
  );

  const openResource = useCallback((relativePath: string): void => {
    setResourcePath(relativePath);
    setResource(null);
    setResourceError(null);
    setResourceMode("rendered");
  }, []);

  useEffect(() => {
    if (!resourcePath) return;
    const api = getJinnApi();
    if (!api) return;
    let cancelled = false;
    setResourceLoading(true);
    setResourceError(null);
    api.memory
      .readSkillResource(skill.path, resourcePath)
      .then((next) => {
        if (!cancelled) setResource(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setResource(null);
          setResourceError(errorText(error, "读取技能资源失败。"));
        }
      })
      .finally(() => {
        if (!cancelled) setResourceLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.path, resourcePath, resourceAttempt]);

  const save = async (): Promise<void> => {
    const api = getJinnApi();
    if (!api || !detail || !detail.editable) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await api.memory.updateSkill(skill.path, draft, detail.revision);
      onSkillsChanged(result.skills);
      setEditing(false);
      const refreshed = await api.memory.getSkillDetail(skill.path);
      setDetail(refreshed);
      setDraft(refreshed.content);
      toast.success("技能已更新并热加载");
    } catch (error) {
      // The draft stays in the editor; nothing is rewritten over the newer file.
      const message = errorText(error, "更新技能失败，本次没有写入。");
      setSaveError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const back = (): void => {
    if (editing) setEditing(false);
    onBack();
  };

  const confirmDelete = async (): Promise<void> => {
    const target = deleteImpact;
    const api = getJinnApi();
    if (!api || !target) return;
    setDeleteBusy(true);
    try {
      const result = await api.memory.deleteSkill(skill.path, { confirmed: true });
      onSkillsChanged(result.skills);
      setDeleteImpact(null);
      onBack();
      if (!result.deleted || !result.trashPath) {
        toast.info("技能已不存在，列表已刷新。");
        return;
      }
      const trashPath = result.trashPath;
      toast.success("已删除个人技能并热重载", {
        action: {
          label: "撤销恢复",
          onClick: () => {
            void api.memory
              .restoreSkill(trashPath)
              .then((restored) => {
                onSkillsChanged(restored.skills);
                toast.success("已恢复技能并热重载。");
              })
              .catch((restoreError: unknown) =>
                toast.error(errorText(restoreError, "恢复失败；回收站里的文件仍在，可以稍后重试。")),
              );
          },
        },
      });
    } catch (error) {
      toast.error(errorText(error, "删除失败，技能保持不变，请重试。"));
    } finally {
      setDeleteBusy(false);
    }
  };

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Button
        ref={backRef}
        variant="ghost"
        size="sm"
        onClick={back}
        className="-ml-2 gap-1 text-xs font-normal text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" />
        返回技能列表
      </Button>
      <div className="flex flex-wrap items-center gap-2">
        {owner && (
          <Button size="sm" variant="secondary" onClick={() => onOpenOwner(owner.id)}>
            查看所属扩展
            <ArrowRight className="size-3.5" />
          </Button>
        )}
        {detail && !detail.editable && <Badge variant="neutral">只读预览</Badge>}
        {detail && detail.editable && <Badge variant="accent">个人技能（可编辑）</Badge>}
      </div>
    </div>
  );

  if (loading && !detail) {
    return (
      <div className="flex flex-col gap-3" onKeyDown={(event) => event.key === "Escape" && back()}>
        {header}
        <p className="py-12 text-center text-xs text-muted-foreground">正在读取技能详情…</p>
      </div>
    );
  }

  if (loadError && !detail) {
    return (
      <div className="flex flex-col gap-3">
        {header}
        <ErrorBanner
          whatHappened={`读取技能「${skill.name}」详情失败：${loadError}`}
          whatToDo="点击「重试」重新读取；如果技能已被移动或删除，返回列表后会刷新。"
          whatIsSafe="技能文件、资源与配置都没有被改动。"
          onRetry={() => setAttempt((value) => value + 1)}
        />
        <div>
          <Button size="sm" variant="outline" onClick={onBack}>
            返回技能列表
          </Button>
        </div>
      </div>
    );
  }

  if (!detail) return <div className="py-12 text-center text-xs text-muted-foreground">技能详情不可用。</div>;

  const readOnly = !detail.editable;
  const resourceIsMarkdown = resource?.kind === "text" && /\.(md|markdown)$/iu.test(resource.relativePath);

  return (
    <div
      data-skill-detail
      className="flex flex-col gap-4"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !editing && !deleteImpact) {
          event.stopPropagation();
          back();
        }
      }}
    >
      {header}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[18px] font-semibold">{detail.skill.name}</h2>
          <Badge variant={detail.editable ? "accent" : "neutral"}>{detail.editable ? "个人创建" : "只读来源"}</Badge>
          {detail.skill.disableModelInvocation ? (
            <Badge variant="warning">不进入模型提示词（仅手动 /skill）</Badge>
          ) : (
            <Badge variant="success">模型可用</Badge>
          )}
          {detail.skill.offeredToModel === false && <Badge variant="neutral">未自动提供给模型</Badge>}
          {detail.skill.origin === "global" && <Badge variant="neutral">其他工具的</Badge>}
        </div>
        {detail.skill.description && <p className="text-xs leading-relaxed text-muted-foreground">{detail.skill.description}</p>}
        <p data-skill-path-line className="font-mono text-[11px] break-all text-muted-foreground">{detail.skill.path}</p>
      </div>

      {detail.diagnostics.length > 0 && (
        <div role="alert" className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
          <div className="font-medium text-warning">加载诊断</div>
          {detail.diagnostics.map((diagnostic, index) => (
            <div key={`${diagnostic.type}-${index}`} className="break-words">
              <span className="mr-1 uppercase">{diagnostic.type}</span>
              {diagnostic.message}
              {diagnostic.path && <span className="ml-1 font-mono break-all opacity-80">({diagnostic.path})</span>}
              {diagnostic.collision && (
                <div className="mt-0.5 font-mono text-[11px] break-all">
                  生效：{diagnostic.collision.winnerPath}；被遮蔽：{diagnostic.collision.loserPath}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {(detail.skill.hides?.length ?? 0) > 0 && (
        <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-warning">
          另有 {detail.skill.hides?.length} 个同名技能不会生效：
          {detail.skill.hides?.map((hidden) => (
            <div key={hidden} className="font-mono text-[11px] break-all">
              {hidden}
            </div>
          ))}
        </div>
      )}

      <section aria-label="技能概览" className="space-y-2.5 rounded-2xl bg-surface-recessed/70 p-5">
        <h3 className="text-[13px] font-semibold">概览</h3>
        <dl className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-muted-foreground">来源</dt>
            <dd className="break-all">{detail.skill.sourceInfo?.source ?? detail.skill.source}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">作用域 / 出处</dt>
            <dd className="break-all">
              {detail.skill.sourceInfo ? `${detail.skill.sourceInfo.scope} · ${detail.skill.sourceInfo.origin}` : "未提供"}
            </dd>
          </div>
          <div className="min-w-0 sm:col-span-2">
            <dt className="text-muted-foreground">技能目录</dt>
            <dd className="font-mono text-[11px] break-all">{detail.skill.baseDir ?? detail.skill.sourceInfo?.baseDir ?? "未提供"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">向模型提供</dt>
            <dd>{detail.skill.offeredToModel === false ? "否（仅手动 /skill:name 调用）" : "是"}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">禁止自动调用</dt>
            <dd>{detail.skill.disableModelInvocation ? "是（模型不会自动选用）" : "否"}</dd>
          </div>
          {owner && (
            <div className="min-w-0">
              <dt className="text-muted-foreground">所属扩展</dt>
              <dd className="break-all">{owner.name}</dd>
            </div>
          )}
          {detail.frontmatter && (
            <>
              <div className="min-w-0">
                <dt className="text-muted-foreground">frontmatter 名称</dt>
                <dd className="break-all">{detail.frontmatter.name ?? "未写"}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">frontmatter 简介</dt>
                <dd className="break-all">{detail.frontmatter.description ?? "未写"}</dd>
              </div>
              {Object.keys(detail.frontmatter.extra).length > 0 && (
                <div className="min-w-0 sm:col-span-2">
                  <dt className="text-muted-foreground">其他 frontmatter 字段</dt>
                  <dd>
                    <pre className="mt-1 overflow-x-auto rounded-lg border border-border bg-surface-recessed p-2 font-mono text-[11px] whitespace-pre-wrap break-words">
                      {JSON.stringify(detail.frontmatter.extra, null, 2)}
                    </pre>
                  </dd>
                </div>
              )}
            </>
          )}
        </dl>
        {detail.frontmatterError && (
          <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-2 text-xs text-destructive">
            {detail.frontmatterError}
          </div>
        )}
      </section>

      <section aria-label="技能正文" className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold">SKILL.md</h3>
            <p className="text-[11px] text-muted-foreground">
              共 {detail.totalChars.toLocaleString()} 字{detail.contentTruncated ? "（显示已截断）" : "，完整显示"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {!editing && (
              <div role="group" aria-label="正文视图" className="flex items-center gap-1">
                <Button size="xs" variant={mode === "rendered" ? "secondary" : "ghost"} aria-pressed={mode === "rendered"} onClick={() => setMode("rendered")}>
                  渲染
                </Button>
                <Button size="xs" variant={mode === "source" ? "secondary" : "ghost"} aria-pressed={mode === "source"} onClick={() => setMode("source")}>
                  源码
                </Button>
              </div>
            )}
            {detail.editable && !editing && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setDraft(detail.content);
                  setSaveError(null);
                  setEditing(true);
                }}
              >
                <Pencil className="size-3.5" />
                编辑技能
              </Button>
            )}
            {detail.editable && !editing && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void getJinnApi()
                    ?.memory.getSkillDeleteImpact(skill.path)
                    .then((impact) => setDeleteImpact(impact))
                    .catch((error: unknown) =>
                      toast.error(errorText(error, "无法读取删除影响范围；没有删除任何文件。")),
                    );
                }}
              >
                <Trash2 className="size-3.5" />
                删除技能…
              </Button>
            )}
          </div>
        </div>

        {editing ? (
          <div className="space-y-2">
            {saveError && (
              <ErrorBanner
                whatHappened={`保存失败：${saveError}`}
                whatToDo="你的草稿仍保留在下面的编辑框中；可先复制草稿，或返回列表刷新后再对比最新内容。"
                whatIsSafe="磁盘上的技能文件保持你打开时的内容，没有被覆盖。"
              />
            )}
            <Textarea
              aria-label="编辑 SKILL.md"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              className="min-h-[50vh] font-mono text-xs"
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setSaveError(null);
                  setDraft(detail.content);
                }}
              >
                取消编辑
              </Button>
              <Button size="sm" variant="default" disabled={saving} onClick={() => void save()}>
                <Save className="size-3.5" />
                {saving ? "保存中…" : "保存并热加载"}
              </Button>
            </div>
          </div>
        ) : mode === "rendered" ? (
          <div className="min-w-0">
            <MarkdownContent content={detail.body} />
          </div>
        ) : (
          <pre className="overflow-x-auto rounded-lg border border-border bg-surface-recessed p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
            {detail.content}
          </pre>
        )}
        {readOnly && (
          <p className="text-[11px] text-muted-foreground">只读来源：这个技能随扩展或其他工具提供，请在它的来源处修改。</p>
        )}
      </section>

      <section aria-label="技能资源" className="space-y-3 rounded-2xl bg-surface-recessed/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-semibold">资源目录（{detail.resourceCount} 个文件）</h3>
            <p className="text-[11px] text-muted-foreground">
              {detail.resourcesTruncated ? "文件过多，目录只列出了前面一部分。" : "按需点击文件预览；符号链接与凭据文件不会读取。"}
            </p>
          </div>
          {detail.impact.linksSkipped > 0 && (
            <Badge variant="warning">{detail.impact.linksSkipped} 个符号链接未跟随</Badge>
          )}
        </div>
        {detail.resources.length === 0 ? (
          <p className="text-xs text-muted-foreground">技能目录里没有其他资源文件。</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-[220px_minmax(0,1fr)]">
            <div className="max-h-[60vh] overflow-y-auto rounded-lg border border-border p-1">
              <ResourceTree nodes={detail.resources} selectedPath={resourcePath} onOpen={(node) => openResource(node.path)} />
            </div>
            <div className="min-w-0 rounded-lg border border-border p-3">
              {resourcePath === null ? (
                <p className="py-6 text-center text-xs text-muted-foreground">在左侧选择资源文件查看内容。</p>
              ) : resourceLoading ? (
                <p className="py-6 text-center text-xs text-muted-foreground">正在读取资源…</p>
              ) : resourceError ? (
                <ErrorBanner
                  whatHappened={`读取资源失败：${resourceError}`}
                  whatToDo="点击「重试」再次读取这个资源。"
                  whatIsSafe="资源文件保持原样，没有被修改。"
                  onRetry={() => setResourceAttempt((value) => value + 1)}
                />
              ) : resource === null ? null : resource.kind === "image" ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="font-mono break-all">{resource.relativePath}</span>
                    <span>{formatBytes(resource.sizeBytes)}</span>
                  </div>
                  <img src={resource.dataUrl} alt={resource.relativePath} className="max-h-[50vh] max-w-full rounded-lg border border-border object-contain" />
                </div>
              ) : resource.kind === "unavailable" ? (
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="font-mono break-all">{resource.relativePath}</span>
                    <span>{formatBytes(resource.sizeBytes)}</span>
                  </div>
                  <p className="text-xs text-warning">{resource.reason}</p>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 text-[11px] text-muted-foreground">
                      <span className="font-mono break-all">{resource.relativePath}</span>
                      <span> · {resource.totalChars.toLocaleString()} 字 · {formatBytes(resource.sizeBytes)}</span>
                    </div>
                    {resourceIsMarkdown && (
                      <div role="group" aria-label="资源视图" className="flex items-center gap-1">
                        <Button
                          size="xs"
                          variant={resourceMode === "rendered" ? "secondary" : "ghost"}
                          aria-pressed={resourceMode === "rendered"}
                          onClick={() => setResourceMode("rendered")}
                        >
                          渲染
                        </Button>
                        <Button
                          size="xs"
                          variant={resourceMode === "source" ? "secondary" : "ghost"}
                          aria-pressed={resourceMode === "source"}
                          onClick={() => setResourceMode("source")}
                        >
                          源码
                        </Button>
                      </div>
                    )}
                  </div>
                  {resource.truncated && (
                    <p className="text-[11px] text-warning">
                      显示前 {resource.text.length.toLocaleString()} 字，全文共 {resource.totalChars.toLocaleString()} 字。
                    </p>
                  )}
                  {resourceIsMarkdown && resourceMode === "rendered" ? (
                    <MarkdownContent content={resource.text} />
                  ) : (
                    <pre className="max-h-[55vh] overflow-auto rounded-lg border border-border bg-surface-recessed p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
                      {resource.text}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        {detail.resourcesTruncated && (
          <p className="text-[11px] text-warning">资源目录超过列出上限；未显示的文件仍保留在技能目录中。</p>
        )}
        {loading && (
          <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <RefreshCw className="size-3 animate-spin motion-reduce:animate-none" />
            正在刷新技能详情…
          </div>
        )}
      </section>

      <Dialog open={deleteImpact !== null} onOpenChange={(open) => { if (!open && !deleteBusy) setDeleteImpact(null); }}>
        <DialogContent className="max-w-lg">
          {deleteImpact && (
            <div className="flex flex-col gap-3">
              <DialogHeader>
                <DialogTitle className="text-[15px] font-semibold">删除个人技能「{detail.skill.name}」？</DialogTitle>
              </DialogHeader>
              <div className="space-y-1.5 rounded-lg border border-border bg-surface-recessed p-3 text-xs">
                <p>
                  将移走整个技能目录：共 {deleteImpact.files} 个文件、{deleteImpact.directories} 个目录、
                  {deleteImpact.resources} 个附加资源。
                </p>
                <p className="font-mono text-[11px] break-all text-muted-foreground">{deleteImpact.baseDir}</p>
                {!deleteImpact.canDelete && (
                  <p className="text-destructive">无法删除：{deleteImpact.reason ?? "这个技能不可删除。"}</p>
                )}
                {deleteImpact.linksSkipped > 0 && (
                  <p className="text-warning">目录里有 {deleteImpact.linksSkipped} 个符号链接，不会被跟随或恢复。</p>
                )}
                <p className="text-muted-foreground">
                  删除后目录会移入 Jinn 回收站（~/.jinn/.trash/skills/），可在提示里撤销；扩展或其他工具提供的技能不在此删除。
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="ghost" disabled={deleteBusy} onClick={() => setDeleteImpact(null)}>
                  取消
                </Button>
                <Button size="sm" variant="destructive" disabled={deleteBusy || !deleteImpact.canDelete} onClick={() => void confirmDelete()}>
                  确认删除并移入回收站
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
