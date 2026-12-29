import { useState, type ReactElement } from "react";
import { CUSTOM_PROVIDER_API_TYPES, type ApiType, type ProviderAuthMode } from "@shared/providers";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getJinnApi } from "@/lib/bridge";
import { useOverlayGuard } from "@/store/overlayRegistry";

const API_LABELS: Readonly<Partial<Record<ApiType, string>>> = {
  "openai-completions": "OpenAI 兼容（Chat Completions）",
  "openai-responses": "OpenAI Responses API",
  "anthropic-messages": "Anthropic Messages API",
  "google-generative-ai": "Google Gemini API",
  "azure-openai-responses": "Azure OpenAI",
  "openai-codex-responses": "OpenAI Codex",
  "google-vertex": "Google Vertex AI",
  "mistral-conversations": "Mistral Conversations",
};

interface ProviderCreateModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (providerId: string, notice: string) => Promise<void>;
}

export function ProviderCreateModal({ open, onClose, onCreated }: ProviderCreateModalProps): ReactElement {
  const [name, setName] = useState("");
  const [providerId, setProviderId] = useState("");
  const [api, setApi] = useState<ApiType>("openai-completions");
  const [authMode, setAuthMode] = useState<ProviderAuthMode>("api-key");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useOverlayGuard(open);

  const reset = (): void => {
    setName("");
    setProviderId("");
    setApi("openai-completions");
    setAuthMode("api-key");
    setBaseUrl("");
    setApiKey("");
    setError("");
  };

  const handleSubmit = async (): Promise<void> => {
    const cleanName = name.trim();
    const cleanId = providerId.trim().toLowerCase();
    if (!cleanName || !cleanId) {
      setError("请填写服务商显示名称与唯一标识（如 volcengine、openrouter）。");
      return;
    }
    const apiClient = getJinnApi();
    if (!apiClient) return;
    setSaving(true);
    setError("");
    try {
      await apiClient.providers.create({
        id: cleanId,
        name: cleanName,
        api,
        authMode,
        ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
      });
      if (authMode === "api-key" && apiKey.trim()) {
        await apiClient.providers.setKey(cleanId, apiKey.trim());
      }
      let notice = `自定义服务商「${cleanName}」已添加。`;
      if (baseUrl.trim() && (authMode === "none" || apiKey.trim())) {
        try {
          const synced = await apiClient.providers.refreshModels(cleanId);
          notice = `已添加「${cleanName}」并同步 ${synced.modelCount} 个模型；请在详情页勾选要启用的模型。`;
        } catch (syncErr) {
          const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
          notice = `已添加「${cleanName}」；自动同步模型未成功（${msg}），可在详情页手动重试或添加模型 ID。`;
        }
      }
      reset();
      onClose();
      await onCreated(cleanId, notice);
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加自定义服务商失败，已有配置未受影响。");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) {
          reset();
          onClose();
        }
      }}
    >
      <DialogContent className="flex max-h-[min(85dvh,calc(100dvh-2rem))] flex-col overflow-hidden sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>添加自定义模型服务</DialogTitle>
          <DialogDescription>
            接入火山引擎、OpenRouter、自建网关或本地 Ollama；密钥仅加密保存在本机钥匙串。
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">显示名称</span>
              <Input
                size="sm"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：火山引擎 / 本地 Ollama"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">唯一标识</span>
              <Input
                size="sm"
                value={providerId}
                onChange={(e) => setProviderId(e.target.value)}
                placeholder="例如：volcengine"
              />
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">接口协议</span>
              <Select value={api} onValueChange={(v) => setApi(v as ApiType)}>
                <SelectTrigger size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CUSTOM_PROVIDER_API_TYPES.map((item) => (
                    <SelectItem key={item} value={item}>
                      {API_LABELS[item] ?? item}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">认证方式</span>
              <Select value={authMode} onValueChange={(v) => setAuthMode(v as ProviderAuthMode)}>
                <SelectTrigger size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="api-key">API 密钥认证</SelectItem>
                  <SelectItem value="none">免密钥本地服务（如 Ollama）</SelectItem>
                </SelectContent>
              </Select>
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="text-muted-foreground">API 地址（Base URL）</span>
            <Input
              size="sm"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="例如：https://ark.cn-beijing.volces.com/api/v3"
            />
          </label>

          {authMode === "api-key" && (
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">API 密钥（可稍后在详情页填写）</span>
              <PasswordInput
                autoComplete="new-password"
                value={apiKey}
                onChange={setApiKey}
                placeholder="sk-...（绝不明文写入配置）"
              />
            </label>
          )}

          {error && (
            <p className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
        </DialogBody>

        <DialogFooter className="border-t border-border pt-3">
          <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button size="sm" variant="default" disabled={saving} onClick={() => void handleSubmit()}>
            {saving ? "保存中..." : "添加服务商"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
