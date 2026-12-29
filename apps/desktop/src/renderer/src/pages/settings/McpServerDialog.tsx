import { Pencil, Plus } from "lucide-react";
import { useEffect, useState, type ReactElement } from "react";
import type { ManagedExtensionInfo, McpExposureMode, McpServerTrust } from "@shared/domain";
import type { McpServerInput, McpServerView } from "@shared/ipc";
import { MCP_PRESETS, MCP_SECRET_NAME_PATTERN, presetSecretName, type McpPreset } from "@shared/mcpPresets";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useOverlayGuard } from "@/store/overlayRegistry";

const SERVER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u;

/** `KEY=VALUE` lines: the key is trimmed, the value keeps its spaces. */
function parseLines(text: string, field: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    if (eq <= 0 || !key) throw new Error(`${field}里有一行不是「名称=值」：${line}`);
    out[key] = line.slice(eq + 1);
  }
  return out;
}

function linesOf(record: Readonly<Record<string, string>> | undefined): string {
  return Object.entries(record ?? {}).map(([key, value]) => `${key}=${value}`).join("\n");
}

interface McpServerDialogProps {
  readonly open: boolean;
  /** The server being edited; `null` to add one. */
  readonly existing: McpServerView | null;
  /** A preset the dialog starts from, when it was opened from that preset's card. */
  readonly initialPresetId?: string | null;
  readonly onClose: () => void;
  readonly onSaveSecret: (name: string, value: string) => Promise<void>;
  readonly onSave: (serverId: string, config: McpServerInput) => Promise<readonly ManagedExtensionInfo[]>;
}

/**
 * Adds or edits one MCP server: a local command or a remote address, with environment
 * variables, request headers and the folders a local server may write to. Keys typed here go
 * to the Keychain; the configuration keeps a `keychain:` reference to it.
 */
export function McpServerDialog({ open, existing, initialPresetId, onClose, onSaveSecret, onSave }: McpServerDialogProps): ReactElement {
  useOverlayGuard(open);
  const [serverId, setServerId] = useState("");
  const [transport, setTransport] = useState<"local" | "remote">("local");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [envText, setEnvText] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [rootsText, setRootsText] = useState("");
  const [exposure, setExposure] = useState<McpExposureMode>("deferred");
  const [trust, setTrust] = useState<McpServerTrust>("standard");
  const [description, setDescription] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [presetId, setPresetId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPreset = (preset: McpPreset): void => {
    setPresetId(preset.id);
    setServerId(preset.id);
    setTransport(preset.transport);
    setUrl(preset.url ?? "");
    setCommand(preset.command ?? "");
    setArgs((preset.args ?? []).join(" "));
    setDescription(preset.summary);
    setSecretName(presetSecretName(preset.id));
    const reference = preset.keyTarget.template.replace("{key}", `keychain:${presetSecretName(preset.id)}`);
    if (preset.keyTarget.kind === "header") setHeadersText(`${preset.keyTarget.name}=${reference}`);
    else setEnvText(`${preset.keyTarget.name}=${reference}`);
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSecretValue("");
    setPresetId(null);
    const config = existing?.config;
    setServerId(existing?.id ?? "");
    setTransport(config?.url ? "remote" : "local");
    setCommand(config?.command ?? "");
    setArgs((config?.args ?? []).join(" "));
    setUrl(config?.url ?? "");
    setEnvText(linesOf(config?.env));
    setHeadersText(linesOf(config?.headers));
    setRootsText((config?.writableRoots ?? []).join("\n"));
    setExposure(config?.exposure ?? "deferred");
    setTrust(config?.trust === "strict" ? "strict" : "standard");
    setDescription(config?.description ?? "");
    setEnabled(config?.enabled ?? true);
    setSecretName(existing ? `mcp:${existing.id}:key` : "");
    // Opened from a preset card: the form starts filled in with that service.
    if (!existing && initialPresetId) {
      const preset = MCP_PRESETS.find((candidate) => candidate.id === initialPresetId);
      if (preset) applyPreset(preset);
    }
  }, [open, existing, initialPresetId]);

  const idValid = SERVER_ID_PATTERN.test(serverId.trim());
  const addressValid = transport === "local" ? command.trim().length > 0 : /^https?:\/\/\S+$/u.test(url.trim());
  const canSave = idValid && addressValid && !saving;

  const handleSave = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      const env = parseLines(envText, "环境变量");
      const headers = parseLines(headersText, "请求头");
      // A key pasted for this server goes to the Keychain first: the configuration only ever names it.
      const trimmedSecretName = secretName.trim();
      if (secretValue && !trimmedSecretName) {
        throw new Error("填了密钥就要给钥匙串条目起个名字（例如 mcp:<服务>:key）。");
      }
      if (secretValue && !MCP_SECRET_NAME_PATTERN.test(trimmedSecretName)) {
        throw new Error("钥匙串条目名称只能包含字母、数字、点、下划线、冒号和连字符；API Key 请填在右侧「密钥」框。");
      }
      if (secretValue) await onSaveSecret(trimmedSecretName, secretValue);
      await onSave(serverId.trim(), {
        ...(transport === "remote" ? { url: url.trim() } : { command: command.trim(), args: args.trim().split(/\s+/u).filter(Boolean) }),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(transport === "local" && rootsText.trim() ? { writableRoots: rootsText.split("\n").map((line) => line.trim()).filter(Boolean) } : {}),
        exposure,
        trust,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(existing?.config.toolExposure ? { toolExposure: existing.config.toolExposure } : {}),
        enabled,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !saving) onClose(); }}>
      <DialogContent className="flex max-h-[min(88dvh,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {existing ? <Pencil className="size-4" /> : <Plus className="size-4" />}
            {existing ? `编辑 MCP 服务 ${existing.id}` : "添加 MCP 服务"}
          </DialogTitle>
          <DialogDescription>密钥只进钥匙串，配置里留引用；保存后会立即检测服务是否应答。</DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3 overflow-y-auto">
          {!existing && (
            <div className="space-y-2 rounded-lg border border-border bg-surface-recessed/50 p-3">
              <div className="text-xs font-medium">常用服务预设</div>
              <div className="flex flex-wrap gap-2">
                {MCP_PRESETS.map((preset) => (
                  <Button key={preset.id} size="xs" variant={presetId === preset.id ? "default" : "secondary"} onClick={() => applyPreset(preset)}>
                    {preset.name}
                  </Button>
                ))}
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {presetId ? MCP_PRESETS.find((p) => p.id === presetId)?.note : "选一个会填好地址和密钥位置，只需粘贴该服务的 API Key。"}
              </p>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">服务 ID</span>
              <Input size="sm" value={serverId} disabled={Boolean(existing)} onChange={(e) => setServerId(e.target.value)} placeholder="例如：tavily" />
            </label>
            <div className="space-y-1 text-xs">
              <span className="text-muted-foreground">类型</span>
              <div className="flex h-8 items-center gap-3">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="mcp-transport" checked={transport === "local"} onChange={() => setTransport("local")} /> 本地命令
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="mcp-transport" checked={transport === "remote"} onChange={() => setTransport("remote")} /> 远程地址
                </label>
              </div>
            </div>
          </div>

          {transport === "local" ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">启动命令</span>
                <Input size="sm" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="例如：npx" />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">参数（空格分隔）</span>
                <Input size="sm" value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y 某个包名" />
              </label>
            </div>
          ) : (
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">服务地址</span>
              <Input size="sm" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/mcp" />
            </label>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">{transport === "local" ? "环境变量（每行 名称=值）" : "请求头（每行 名称=值）"}</span>
              <Textarea className="min-h-20 font-mono text-[11px]" value={transport === "local" ? envText : headersText} onChange={(e) => (transport === "local" ? setEnvText : setHeadersText)(e.target.value)} placeholder={"API_KEY=keychain:mcp:my-server:key"} />
            </label>
            {transport === "local" ? (
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">可写目录（每行一个绝对路径，可选）</span>
                <Textarea className="min-h-20 font-mono text-[11px]" value={rootsText} onChange={(e) => setRootsText(e.target.value)} placeholder="/Users/你/项目目录" />
              </label>
            ) : (
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">环境变量（每行 名称=值，可选）</span>
                <Textarea className="min-h-20 font-mono text-[11px]" value={envText} onChange={(e) => setEnvText(e.target.value)} />
              </label>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            值里写 <code>keychain:名称</code> 可以引用钥匙串里的密钥（例如 <code>Authorization=Bearer keychain:名称</code>），密钥本身不会写进配置文件。
          </p>

          <div className="space-y-2 rounded-lg border border-border p-3">
            <div className="text-xs font-medium">钥匙串密钥</div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">条目名称</span>
                <Input size="sm" value={secretName} onChange={(e) => setSecretName(e.target.value)} placeholder="mcp:my-server:key" />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-muted-foreground">密钥</span>
                <PasswordInput inputClassName="h-8 text-sm" value={secretValue} onChange={setSecretValue} placeholder="粘贴 API Key" autoComplete="off" />
              </label>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              填了密钥就存进钥匙串（留空则不动已有条目）。在上方用 <code>keychain:</code> 加这个条目名称引用它。
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">工具加载方式</span>
              <Select value={exposure} onValueChange={(v) => setExposure(v as McpExposureMode)}>
                <SelectTrigger size="sm" aria-label="工具加载方式" className="w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="deferred">按需搜索（推荐，节省上下文）</SelectItem>
                  <SelectItem value="direct">直接声明（每轮直接可见）</SelectItem>
                  <SelectItem value="hidden">已隐藏（暂不向模型提供）</SelectItem>
                  {exposure === "codemode" && (
                    <SelectItem value="codemode" disabled>仅脚本（当前版本未启用）</SelectItem>
                  )}
                </SelectContent>
              </Select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">服务用途说明（可选）</span>
              <Input
                size="sm"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="例如：网页搜索与正文提取"
              />
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground">审批策略</span>
            <Select value={trust} onValueChange={(v) => setTrust(v as McpServerTrust)}>
              <SelectTrigger size="sm" aria-label="审批策略" className="w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="standard">常规放行（发送、删除、支付等不可逆动作仍会先问）</SelectItem>
                <SelectItem value="strict">每次调用都确认（只读调用除外）</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              常规放行只对会改变外部状态且收不回来的动作停下来问你；高敏服务（银行、生产运维等）建议选「每次调用都确认」。
            </p>
          </label>

          <label className="flex items-center justify-between gap-3 text-xs">
            <span>保存后启用</span>
            <Switch checked={enabled} aria-label="保存后启用该服务" onCheckedChange={setEnabled} />
          </label>

          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
              没能保存：{error}。已有配置未改动；修正后可以再保存。
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          <Button variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
          <Button disabled={!canSave} onClick={() => void handleSave()}>
            {saving ? "保存中…" : existing ? "保存修改" : "添加并检测"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
