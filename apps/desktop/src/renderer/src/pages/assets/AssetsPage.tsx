import { Database, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { ErrorBanner } from "@/components/domains/ErrorBanner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader, PageShell } from "@/components/ui/page-layout";
import { SearchInput } from "@/components/ui/search-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { getJinnApi } from "@/lib/bridge";
import { ipcErrorMessage } from "@/lib/ipcError";
import type {
  AssetCheckResult,
  AssetFieldDefinition,
  AssetInput,
  AssetRecord,
  AssetType,
  AssetTypeDefinition,
} from "../../../../../../../packages/host-sdk/src/assetContract";

const FALLBACK_LABELS: Readonly<Record<string, string>> = {
  project: "项目实体",
  domain: "域名",
  website: "网站",
  app: "应用",
  repository: "代码仓库",
  file: "文件 / 配置",
  data: "数据资源",
  infrastructure: "基础设施 / 设备",
  service: "服务 / 接口",
  channel: "渠道账号",
  resource: "通用资源",
};

const CHECK_LABELS: Readonly<Record<AssetCheckResult, { readonly label: string; readonly variant: "neutral" | "warning" | "destructive" }>> = {
  ok: { label: "已连通", variant: "neutral" },
  unreachable: { label: "暂不可达", variant: "destructive" },
  stale: { label: "待更新", variant: "warning" },
  unknown: { label: "未检测", variant: "neutral" },
};

const CUSTOM_TYPE_VALUE = "__custom__";
const EMPTY_SELECT = "__empty__";

const blank = (type: AssetType): AssetInput => ({
  type: type || "resource",
  key: `${(type || "resource").replace(/[^a-z0-9_-]/g, "")}-${crypto.randomUUID().slice(0, 8)}`,
  name: "",
  locator: "",
  content: "",
  source: "user:manual",
  updatedBy: "user",
});

function CheckBadge({ value }: { readonly value?: AssetCheckResult | null }): ReactElement | null {
  if (!value) return null;
  const spec = CHECK_LABELS[value];
  return spec ? <Badge variant={spec.variant}>{spec.label}</Badge> : null;
}

export function AssetsPage(): ReactElement {
  const [type, setType] = useState<AssetType | "all">("all");
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<readonly AssetRecord[]>([]);
  const [typeDefinitions, setTypeDefinitions] = useState<readonly AssetTypeDefinition[]>([]);
  const [total, setTotal] = useState(0);
  const [matched, setMatched] = useState(0);
  const [complete, setComplete] = useState(true);
  const [page, setPage] = useState(0);
  const [fields, setFields] = useState<readonly AssetFieldDefinition[]>([]);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [fieldsLoading, setFieldsLoading] = useState(false);
  const [selected, setSelected] = useState<AssetRecord | null>(null);
  const [editing, setEditing] = useState<AssetRecord | null>(null);
  const [draft, setDraft] = useState<AssetInput | null>(null);
  const [customTypeInput, setCustomTypeInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const seq = useRef(0);

  const labelForType = useCallback(
    (typeKey: string): string => {
      const def = typeDefinitions.find((t) => t.typeKey === typeKey);
      return def?.label || FALLBACK_LABELS[typeKey] || typeKey;
    },
    [typeDefinitions],
  );

  const typeOptions = useMemo(() => {
    if (typeDefinitions.length > 0) return typeDefinitions.filter((t) => !t.mergedInto);
    return Object.entries(FALLBACK_LABELS).map(([typeKey, label]) => ({
      typeKey,
      label,
      description: "",
      aliases: [],
      locatorKind: "any" as const,
      fields: [],
      builtin: true,
      mergedInto: null,
      createdAt: "",
      updatedAt: "",
    }));
  }, [typeDefinitions]);

  const load = useCallback(async (): Promise<void> => {
    const generation = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const api = getJinnApi()?.assets;
      if (!api) throw new Error("资产服务未接入");
      const result = await api.discover({
        type: type === "all" ? undefined : type,
        query,
        limit: 50,
        offset: page * 50,
      });
      if (generation !== seq.current) return;
      setRecords(result.records);
      setTypeDefinitions(result.typeDefinitions ?? []);
      setTotal(result.totalRecords);
      setMatched(result.matched);
      setComplete(result.complete);
      setSelected((previous) => {
        if (!previous) return null;
        return result.records.find((row) => row.id === previous.id) ?? null;
      });
    } catch (e) {
      if (generation === seq.current) setError(ipcErrorMessage(e));
    } finally {
      if (generation === seq.current) setLoading(false);
    }
  }, [type, query, page]);

  useEffect(() => {
    setLoading(true);
    const timer = setTimeout(() => void load(), 160);
    return () => {
      clearTimeout(timer);
      seq.current++;
    };
  }, [load]);

  // Hydrate full detail + intra-asset links when a record is selected.
  const selectedId = selected?.id;
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const api = getJinnApi()?.assets;
    if (!api?.getById) return;
    void api
      .getById(selectedId)
      .then((detail) => {
        if (active && detail) setSelected(detail);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [selectedId]);

  const draftType = draft?.type;
  useEffect(() => {
    let active = true;
    if (!draftType || draftType === CUSTOM_TYPE_VALUE) {
      setFields([]);
      setFieldsLoading(false);
      setFieldError(null);
      return;
    }
    setFieldsLoading(true);
    setFieldError(null);
    setFields([]);
    const api = getJinnApi()?.assets;
    if (!api) {
      setFieldError("资产服务不可用");
      setFieldsLoading(false);
      return;
    }
    void api
      .schema(draftType)
      .then((result) => {
        if (active) setFields(result.fields);
      })
      .catch((err) => {
        if (active) setFieldError(ipcErrorMessage(err));
      })
      .finally(() => {
        if (active) setFieldsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [draftType]);

  const visible = records;
  const current = selected && visible.some((row) => row.id === selected.id) ? selected : null;

  function openEditor(record?: AssetRecord): void {
    setEditing(record ?? null);
    setCustomTypeInput("");
    setDraft(
      record
        ? {
            type: record.type,
            key: record.key,
            name: record.name,
            locator: record.locator,
            content: record.content,
            source: record.source,
            aliases: record.aliases,
            tags: record.tags,
            attributes: record.attributes,
            checkResult: record.checkResult ?? null,
            lastCheckedAt: record.lastCheckedAt ?? null,
            updatedBy: "user",
          }
        : blank(type === "all" ? "resource" : type),
    );
    setEditError(null);
    setNotice("");
  }

  async function save(): Promise<void> {
    if (!draft || busy || fieldsLoading || fieldError) return;
    const resolvedType = draft.type === CUSTOM_TYPE_VALUE ? customTypeInput.trim() : draft.type;
    if (!resolvedType) {
      setEditError("请输入自定义资产类型标识（如 config_profile、hardware_device）");
      return;
    }
    setBusy(true);
    setEditError(null);
    try {
      const api = getJinnApi()?.assets;
      if (!api) throw new Error("资产服务未接入");
      const payload: AssetInput = { ...draft, type: resolvedType, updatedBy: "user" };
      if (editing) {
        const updated = await api.update({
          type: editing.type,
          id: editing.id,
          expectedRevision: editing.revision,
          data: payload,
        });
        setSelected(updated);
        setNotice("资产已更新");
      } else {
        const receipt = await api.add(payload);
        setSelected(receipt.record);
        setNotice(receipt.status === "created" ? "资产已登记" : "同一资源已存在，未覆盖原记录");
      }
      setDraft(null);
      setEditing(null);
      await load();
    } catch (e) {
      setEditError(ipcErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(record: AssetRecord): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const api = getJinnApi()?.assets;
      if (!api?.remove) throw new Error("资产删除接口不可用");
      const removed = await api.remove({ id: record.id, expectedRevision: record.revision });
      if (removed) {
        setSelected(null);
        setNotice(`已删除资产「${record.name}」`);
        await load();
      }
    } catch (e) {
      setError(ipcErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PageShell width="wide">
      <PageHeader
        title="资产"
        description="管理个人实际资源与定位信息，支持内置与自定义类型；Agent 可在授权范围内直接登记、检索和更新。"
        actions={
          <>
            <Button variant="surface" size="sm" shape="pill" disabled={loading} onClick={() => void load()}>
              <RefreshCw className="size-3.5 text-muted-foreground" />
              刷新
            </Button>
            <Button size="sm" shape="pill" onClick={() => openEditor()}>
              <Plus className="size-3.5" />
              添加资产
            </Button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          wrapperClassName="min-w-44"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPage(0);
          }}
          onClear={() => {
            setQuery("");
            setPage(0);
          }}
          placeholder="搜索名称、别名、资源地址、标签或描述"
          aria-label="搜索资产"
        />
        <Select
          value={type}
          onValueChange={(v) => {
            setType(v);
            setSelected(null);
            setPage(0);
          }}
        >
          <SelectTrigger size="sm" aria-label="资产类型" className="h-8.5 min-w-30 rounded-full border-0 bg-surface-recessed px-3 text-xs shadow-none">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部类型</SelectItem>
            {typeOptions.map((t) => (
              <SelectItem key={t.typeKey} value={t.typeKey}>
                {t.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {notice && (
        <p role="status" className="rounded-2xl bg-surface-recessed/75 px-4 py-2.5 text-xs text-foreground">
          {notice}
        </p>
      )}
      {error && (
        <ErrorBanner
          whatHappened={`读取资产列表失败：${error}`}
          whatToDo="点击「重试」重新读取；或先调整筛选条件。"
          whatIsSafe="已登记的资产记录保存在本地，没有丢失或改动。"
          onRetry={() => void load()}
        />
      )}

      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(300px,0.65fr)]">
        <section className="flex min-w-0 flex-col overflow-hidden rounded-2xl bg-surface-recessed/70 p-2">
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
            <span>
              {loading
                ? "正在读取…"
                : `当前显示 ${visible.length} 条 · 匹配 ${matched} / 库内 ${total}${complete ? "" : "（部分结果）"}`}
            </span>
            <span className="flex items-center gap-1">
              <Button variant="ghost" size="xs" className="rounded-full" disabled={loading || page === 0} onClick={() => setPage((v) => v - 1)}>
                上一页
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="rounded-full"
                disabled={loading || (page + 1) * 50 >= matched}
                onClick={() => setPage((v) => v + 1)}
              >
                下一页
              </Button>
            </span>
          </div>
          {!loading && !error && visible.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-14 text-center text-sm text-muted-foreground">
              <Database className="size-6 opacity-40" />
              <p className="text-[13px]">没有匹配的资源</p>
              <p className="text-xs">尝试其他筛选条件，或添加任意本地/线上资源（支持自定义类型）。</p>
            </div>
          ) : (
            <div className="max-h-[62vh] overflow-auto">
              <table className="w-full min-w-[500px] table-fixed text-left text-sm">
                <thead className="sticky top-0 z-10 bg-surface-recessed/95 text-[11px] text-muted-foreground backdrop-blur-sm">
                  <tr>
                    <th className="w-[46%] px-3 py-2 font-medium">资源</th>
                    <th className="w-[18%] px-2 py-2 font-medium">类型</th>
                    <th className="w-[20%] px-2 py-2 font-medium">关联项目</th>
                    <th className="w-[16%] px-2 py-2 font-medium">来源 / 检测</th>
                  </tr>
                </thead>
                <tbody aria-busy={loading}>
                  {!loading &&
                    visible.map((record) => (
                      <tr
                        key={record.id}
                        className={`transition-colors ${current?.id === record.id ? "bg-background shadow-2xs" : "hover:bg-background/60"}`}
                      >
                        <td className="min-w-0 rounded-l-xl p-0">
                          <button
                            type="button"
                            className="block w-full min-w-0 px-3 py-2.5 text-left focus-visible:outline-ring"
                            onClick={() => setSelected(record)}
                            aria-label={`查看资产 ${record.name}`}
                            aria-pressed={current?.id === record.id}
                          >
                            <span className="block truncate text-[13px] font-medium" title={record.name}>
                              {record.name}
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground" title={record.locator}>
                              {record.locator}
                            </span>
                          </button>
                        </td>
                        <td className="px-2 text-xs text-foreground/80">{labelForType(record.type)}</td>
                        <td className="truncate px-2 text-xs text-muted-foreground" title={record.projectName}>
                          {record.projectName || "—"}
                        </td>
                        <td className="rounded-r-xl px-2 text-xs text-muted-foreground">
                          <CheckBadge value={record.checkResult} />
                          {!record.checkResult && <span className="truncate block max-w-24" title={record.source}>{record.source || "—"}</span>}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="min-w-0 space-y-4 rounded-2xl bg-surface-recessed/70 p-5" aria-label="资产详情">
          {current ? (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[11px] text-muted-foreground">{labelForType(current.type)}</p>
                  <h2 className="mt-0.5 break-words text-[15px] font-semibold tracking-tight">{current.name}</h2>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7.5 rounded-full bg-background/85 px-3 text-xs font-medium hover:bg-background"
                    onClick={() => openEditor(current)}
                  >
                    编辑资产
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7.5 rounded-full bg-background/85 px-2.5 text-xs text-destructive hover:bg-destructive/10"
                    disabled={busy}
                    onClick={() => void handleRemove(current)}
                    aria-label="删除资产"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
              <CheckBadge value={current.checkResult} />
              <dl className="space-y-3 rounded-xl bg-background/85 p-3.5 text-xs">
                <div>
                  <dt className="text-[11px] text-muted-foreground">规范引用</dt>
                  <dd className="mt-0.5 break-all font-mono text-[11px] select-text">{current.ref || `asset:${current.id}`}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">资源地址</dt>
                  <dd className="mt-0.5 break-all font-mono select-text">{current.locator}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">稳定标识</dt>
                  <dd className="mt-0.5 break-all font-mono select-text">{current.key}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">关联项目</dt>
                  <dd className="mt-0.5 break-words">{current.projectName || "未关联"}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">来源</dt>
                  <dd className="mt-0.5 break-words">{current.source}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">最近更新</dt>
                  <dd className="mt-0.5">
                    {current.updatedAt || current.observedAt || "未知"} · {current.updatedBy}
                  </dd>
                </div>
              </dl>

              {current.links && current.links.length > 0 ? (
                <div className="space-y-1.5 rounded-xl bg-background/85 p-3.5 text-xs">
                  <h3 className="text-[11px] font-medium text-muted-foreground">资产关联 ({current.links.length})</h3>
                  {current.links.map((lk) => (
                    <div key={lk.id} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono text-muted-foreground">
                        {lk.direction === "outgoing" ? `→ ${lk.relation}` : `← ${lk.relation}`}
                      </span>
                      <span className="truncate font-medium">{lk.peerName || lk.peerRef}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              {(current.aliases?.length ||
                current.tags?.length ||
                Object.values(current.attributes ?? {}).some((v) => v !== null)) ? (
                <dl className="space-y-2 rounded-xl bg-background/85 p-3.5 text-xs">
                  {current.aliases?.length ? (
                    <div>
                      <dt className="text-[11px] text-muted-foreground">别名</dt>
                      <dd>{current.aliases.join("、")}</dd>
                    </div>
                  ) : null}
                  {current.tags?.length ? (
                    <div>
                      <dt className="text-[11px] text-muted-foreground">标签</dt>
                      <dd>{current.tags.join("、")}</dd>
                    </div>
                  ) : null}
                  {Object.entries(current.attributes ?? {})
                    .filter(([, v]) => v !== null)
                    .map(([k, v]) => (
                      <div key={k}>
                        <dt className="text-[11px] text-muted-foreground">{k}</dt>
                        <dd className="break-all">{String(v)}</dd>
                      </div>
                    ))}
                </dl>
              ) : null}

              <div className="rounded-xl bg-background/85 p-3.5">
                <h3 className="mb-1.5 text-[11px] font-medium text-muted-foreground">资源说明</h3>
                <div className="whitespace-pre-wrap break-words text-xs leading-relaxed">
                  {current.content || "暂无补充信息"}
                </div>
              </div>
            </>
          ) : (
            <div className="py-12 text-center text-xs text-muted-foreground">
              选择一项资源，查看地址、属性、来源和关联关系。
            </div>
          )}
        </section>
      </div>

      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setDraft(null);
            setEditing(null);
          }
        }}
      >
        <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden sm:max-w-xl" showCloseButton={!busy}>
          <DialogHeader>
            <DialogTitle className="text-[15px] font-semibold">{editing ? "编辑资产" : "添加资产"}</DialogTitle>
            <DialogDescription>登记具体资源与定位信息，支持内置类型、通用资源及自定义类型。请勿填入明文密钥，敏感凭据请使用 keychain:&lt;名称&gt; 引用。</DialogDescription>
          </DialogHeader>
          {draft && (
            <>
              <DialogBody className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">类型</span>
                    <Select
                      disabled={busy}
                      value={draft.type ?? "resource"}
                      onValueChange={(v) => setDraft({ ...draft, type: v })}
                    >
                      <SelectTrigger size="sm" aria-label="资产类型编辑" className="w-full text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {typeOptions.map((t) => (
                          <SelectItem key={t.typeKey} value={t.typeKey}>
                            {t.label}
                          </SelectItem>
                        ))}
                        <SelectItem value={CUSTOM_TYPE_VALUE}>+ 自定义类型…</SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                  {draft.type === CUSTOM_TYPE_VALUE ? (
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">自定义类型标识（ASCII）</span>
                      <Input
                        size="sm"
                        disabled={busy}
                        value={customTypeInput}
                        onChange={(e) => setCustomTypeInput(e.target.value)}
                        placeholder="例如 config_profile、hardware_device"
                      />
                    </label>
                  ) : (
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">检测状态（可选）</span>
                      <Select
                        disabled={busy}
                        value={draft.checkResult ?? EMPTY_SELECT}
                        onValueChange={(v) =>
                          setDraft({ ...draft, checkResult: v === EMPTY_SELECT ? null : (v as AssetCheckResult) })
                        }
                      >
                        <SelectTrigger size="sm" aria-label="检测状态编辑" className="w-full text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={EMPTY_SELECT}>未设置</SelectItem>
                          <SelectItem value="ok">已连通</SelectItem>
                          <SelectItem value="unreachable">暂不可达</SelectItem>
                          <SelectItem value="stale">待更新</SelectItem>
                          <SelectItem value="unknown">未检测</SelectItem>
                        </SelectContent>
                      </Select>
                    </label>
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">名称</span>
                    <Input
                      size="sm"
                      value={draft.name}
                      disabled={busy}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">稳定标识</span>
                    <Input
                      size="sm"
                      className="font-mono text-xs"
                      value={draft.key ?? ""}
                      disabled={Boolean(editing) || busy}
                      onChange={(e) => setDraft({ ...draft, key: e.target.value })}
                    />
                  </label>
                </div>

                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">资源地址或标识</span>
                  <Input
                    size="sm"
                    value={draft.locator}
                    disabled={busy}
                    onChange={(e) => setDraft({ ...draft, locator: e.target.value })}
                    placeholder="域名、URL、本地路径、Bundle ID 或设备/配置标识"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="space-y-1 text-xs">
                    <span className="text-muted-foreground">来源</span>
                    <Input
                      size="sm"
                      value={draft.source}
                      disabled={busy}
                      onChange={(e) => setDraft({ ...draft, source: e.target.value })}
                    />
                  </label>
                  {draft.type !== "project" && (
                    <label className="space-y-1 text-xs">
                      <span className="text-muted-foreground">关联项目（可选项目标识）</span>
                      <Input
                        size="sm"
                        value={draft.projectKey ?? ""}
                        disabled={busy}
                        onChange={(e) => setDraft({ ...draft, projectKey: e.target.value })}
                        placeholder={editing?.projectName ? `当前：${editing.projectName}；留空保留` : "例如 jinn"}
                      />
                    </label>
                  )}
                </div>

                {fieldsLoading ? (
                  <p className="text-xs text-muted-foreground">正在读取资产属性…</p>
                ) : fieldError ? (
                  <ErrorBanner
                    whatHappened={`无法读取扩展属性：${fieldError}`}
                    whatToDo="可以关闭弹窗后重试。"
                    whatIsSafe="已有属性不会因空表单被清除。"
                  />
                ) : (
                  <>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="space-y-1 text-xs">
                        <span className="text-muted-foreground">别名（逗号分隔）</span>
                        <Input
                          size="sm"
                          disabled={busy}
                          value={(draft.aliases ?? []).join(",")}
                          onChange={(e) => setDraft({ ...draft, aliases: e.target.value.split(/[,，]/u) })}
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="text-muted-foreground">标签（逗号分隔）</span>
                        <Input
                          size="sm"
                          disabled={busy}
                          value={(draft.tags ?? []).join(",")}
                          onChange={(e) => setDraft({ ...draft, tags: e.target.value.split(/[,，]/u) })}
                        />
                      </label>
                    </div>
                    {fields.length > 0 && (
                      <div className="grid gap-3 sm:grid-cols-2">
                        {fields.map((field) => (
                          <label key={field.key} className="space-y-1 text-xs">
                            <span className="text-muted-foreground">{field.label ? `${field.label} (${field.key})` : field.key}</span>
                            {field.kind === "checkbox" ? (
                              <Select
                                disabled={busy}
                                value={
                                  draft.attributes?.[field.key] === true
                                    ? "true"
                                    : draft.attributes?.[field.key] === false
                                      ? "false"
                                      : EMPTY_SELECT
                                }
                                onValueChange={(v) =>
                                  setDraft({
                                    ...draft,
                                    attributes: {
                                      ...draft.attributes,
                                      [field.key]: v === EMPTY_SELECT ? null : v === "true",
                                    },
                                  })
                                }
                              >
                                <SelectTrigger size="sm" className="w-full text-xs">
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value={EMPTY_SELECT}>未设置</SelectItem>
                                  <SelectItem value="true">是</SelectItem>
                                  <SelectItem value="false">否</SelectItem>
                                </SelectContent>
                              </Select>
                            ) : (
                              <Input
                                size="sm"
                                aria-label={field.key}
                                disabled={busy}
                                type={field.kind === "number" ? "number" : field.kind === "date" ? "date" : "text"}
                                value={String(draft.attributes?.[field.key] ?? "")}
                                onChange={(e) =>
                                  setDraft({
                                    ...draft,
                                    attributes: {
                                      ...draft.attributes,
                                      [field.key]:
                                        e.target.value === ""
                                          ? null
                                          : field.kind === "number"
                                            ? Number(e.target.value)
                                            : e.target.value,
                                    },
                                  })
                                }
                              />
                            )}
                          </label>
                        ))}
                      </div>
                    )}
                  </>
                )}

                <label className="block space-y-1 text-xs">
                  <span className="text-muted-foreground">资源说明</span>
                  <Textarea
                    className="min-h-24 text-xs"
                    disabled={busy}
                    value={draft.content}
                    onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  />
                </label>

                {editError && (
                  <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
                    没能保存：{editError}。已有资产记录未改动；修正后可重试。
                  </div>
                )}
              </DialogBody>
              <DialogFooter>
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setDraft(null);
                    setEditing(null);
                  }}
                >
                  取消
                </Button>
                <Button
                  disabled={
                    busy ||
                    fieldsLoading ||
                    Boolean(fieldError) ||
                    !draft.name.trim() ||
                    !draft.locator.trim() ||
                    !draft.source.trim()
                  }
                  onClick={() => void save()}
                >
                  {busy ? "正在保存…" : "保存"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
