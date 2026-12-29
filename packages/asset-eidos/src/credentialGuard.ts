import { isAbsolute } from "node:path";
import type { AssetValue } from "../../host-sdk/src/assetContract";

/**
 * 3-state credential validation for open personal assets (K10 / Owner Directive #5):
 *   1. Plaintext secret -> REJECT (fail-closed on disk zero-plaintext redline).
 *   2. Credential reference (`keychain:<name>`, `vault:<name>`, `${ENV_VAR}`) -> STRICTLY VALIDATE syntax.
 *   3. Normal metadata (SHA-256, UUID, structural `*_key`, non-secret URL query params) -> ALLOW.
 */

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bghp_[A-Za-z0-9]{30,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bya29\.[0-9A-Za-z\-_]+\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/,
  /\bGOCSPX-[A-Za-z0-9_-]{16,}\b/,
  /\bxai-[A-Za-z0-9_-]{20,}\b/,
  /\brk_live_[A-Za-z0-9]{20,}\b/,
  /\bwhsec_[A-Za-z0-9]{20,}\b/,
  /\bhf_[A-Za-z0-9]{30,}\b/,
  /\bnvapi-[A-Za-z0-9_-]{40,}\b/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bsk[-_](?:live|proj|test|dev)[-_][A-Za-z0-9_-]{16,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bhooks\.slack\.com\/services\/[A-Za-z0-9/]{10,}/,
  /\bdiscord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/,
];

const INLINE_CREDENTIAL_ASSIGNMENT =
  /\b(?:password|passwd|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token|bearer)\s*[:=]\s*["']?([^\s"',;]{8,})["']?/iu;

const VALID_KEYCHAIN_OR_VAULT_REF = /^(?:keychain|vault):[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/u;
const VALID_ENV_REF = /^\$\{[A-Z_][A-Z0-9_]{0,63}\}$/u;
const MALFORMED_CREDENTIAL_REF_PREFIX = /^(?:keychain|vault):/iu;

const SENSITIVE_ATTR_KEY =
  /(?:^|[_-])(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|bearer|auth(?:orization)?|pat|webhook)(?:$|[_-])/i;

const NON_SECRET_STRUCTURAL_KEY =
  /^(?:[\w-]*[_-])?(?:idempotency|source|primary|foreign|cache|sort|partition|dedupe|dedup|decision|routing|object|record|run|lookup|unique|composite|business|group|bucket|index|map|table|column|row|node|item|entry|event|message|thread|public|hot|shortcut|modifier|function|translation|i18n|locale|react|component|cursor|shard|chunk)[_-]key$/i;

const SENSITIVE_KEY_QUALIFIER = /(?:secret|token|password|passwd|private|auth|api|access|cred)/i;

const SENSITIVE_URL_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "pwd",
  "auth",
  "authorization",
  "key",
  "private_key",
  "client_secret",
  "sig",
  "signature",
  "credential",
  "session",
  "session_id",
  "x-amz-security-token",
  "x-amz-signature",
]);

const BENIGN_STATUS_WORDS = new Set([
  "configured",
  "unconfigured",
  "missing",
  "expired",
  "enabled",
  "disabled",
  "unknown",
  "none",
  "nil",
  "null",
  "unset",
  "present",
  "valid",
  "invalid",
  "required",
  "optional",
  "true",
  "false",
  "yes",
  "no",
  "redacted",
]);

export function isValidCredentialReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.includes("..")) return false;
  return VALID_KEYCHAIN_OR_VAULT_REF.test(trimmed) || VALID_ENV_REF.test(trimmed);
}

export function isSensitiveAttributeKey(key: string): boolean {
  if (NON_SECRET_STRUCTURAL_KEY.test(key) && !SENSITIVE_KEY_QUALIFIER.test(key)) return false;
  return SENSITIVE_ATTR_KEY.test(key);
}

export function containsPlaintextSecretShape(text: string): boolean {
  if (!text) return false;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  const inline = INLINE_CREDENTIAL_ASSIGNMENT.exec(text);
  if (inline?.[1]) {
    const candidate = inline[1].trim();
    if (
      !isValidCredentialReference(candidate) &&
      !/^\[REDACTED[^\]]*\]$/.test(candidate) &&
      !BENIGN_STATUS_WORDS.has(candidate.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

/** Validates credential references and rejects plaintext secrets inside any text field. */
export function assertNoPlaintextSecretInText(text: string, fieldLabel: string): void {
  const trimmed = text.trim();
  if (MALFORMED_CREDENTIAL_REF_PREFIX.test(trimmed)) {
    if (!isValidCredentialReference(trimmed)) {
      throw new Error(
        `${fieldLabel}中的凭据引用格式不合法（收到：${trimmed.slice(0, 60)}）。合法格式为 keychain:<名称> 或 vault:<名称>（仅 ASCII 字母/数字/._:/@-，不含空格与 ..）。`,
      );
    }
    return;
  }
  if (containsPlaintextSecretShape(text)) {
    throw new Error(
      `${fieldLabel}包含疑似明文密钥或凭据，已拒绝写入磁盘。请先将凭据存入系统钥匙串，再以 keychain:<名称> 引用；未改动任何资产。`,
    );
  }
}

/** Validates an attribute `(key, value)` pair under the 3-state credential rule. */
export function assertSafeAssetAttribute(key: string, value: AssetValue): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (!trimmed) return;

  if (MALFORMED_CREDENTIAL_REF_PREFIX.test(trimmed)) {
    if (!isValidCredentialReference(trimmed)) {
      throw new Error(
        `属性 ${key} 的凭据引用格式不合法（收到：${trimmed.slice(0, 60)}）。请使用 keychain:<名称> 或 vault:<名称> 且不包含空格或 ..。`,
      );
    }
    return;
  }

  if (isValidCredentialReference(trimmed) || /^\[REDACTED[^\]]*\]$/.test(trimmed)) {
    return;
  }

  if (containsPlaintextSecretShape(trimmed)) {
    throw new Error(
      `属性 ${key} 包含疑似明文密钥或凭据，已拒绝写入。请使用 keychain:<名称> 引用代替明文。`,
    );
  }

  if (isSensitiveAttributeKey(key) && !BENIGN_STATUS_WORDS.has(trimmed.toLowerCase())) {
    throw new Error(
      `敏感属性 ${key} 不能直接存放明文值；请改用合法的凭据引用（如 keychain:<名称> 或 \${ENV_VAR}），或仅记录状态词（如 configured/missing）。`,
    );
  }
}

/**
 * Validates an open asset locator:
 * - Accepts domains, HTTP(S) URLs (including non-secret query params), local absolute/`~/` paths,
 *   App bundle IDs, emails, URIs (`ssh://`, `s3://`, `arn:...`, `config:...`, `device:...`), and
 *   compact resource identifiers.
 * - Rejects credentials in URLs (`user:pass@`, `?token=...`), plaintext secrets, multiline prose,
 *   or long narrative sentences.
 */
export function validateOpenLocator(typeKey: string, raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || Buffer.byteLength(raw) > 4096 || raw.includes("\0")) {
    throw new Error("资源地址或标识不能为空且须在 4KB 以内。");
  }
  const value = raw.trim();
  if (/[\r\n]/u.test(value)) {
    throw new Error("资源地址或标识必须是单行定位信息，不能是多行正文。");
  }
  assertNoPlaintextSecretInText(value, "资源地址");

  if (typeKey === "domain") {
    const domain = value.toLowerCase().replace(/\.$/u, "");
    if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)) {
      throw new Error("域名类型的资源地址须为具体主机名（如 example.com）。");
    }
    return domain;
  }

  // Local absolute or ~/ paths (may legally contain spaces in macOS paths like `~/Library/Application Support/...`).
  if (isAbsolute(value) || value === "~" || value.startsWith("~/")) {
    return value;
  }

  // Standard URLs (http/https/ssh/s3/file/etc.)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`资源 URL 格式无效（${value.slice(0, 100)}）。`);
    }
    if (parsed.username || parsed.password) {
      throw new Error("资源 URL 不能包含内嵌用户名或密码，请改用 keychain:<名称> 引用凭据。");
    }
    for (const [paramKey, paramVal] of parsed.searchParams.entries()) {
      const lowerKey = paramKey.toLowerCase();
      if (SENSITIVE_URL_QUERY_KEYS.has(lowerKey) && paramVal.trim() && !isValidCredentialReference(paramVal)) {
        throw new Error(`资源 URL 查询参数「${paramKey}」疑似携带凭据，已拒绝保存；请移除敏感参数后再登记。`);
      }
      assertNoPlaintextSecretInText(paramVal, `URL 参数 ${paramKey}`);
    }
    return parsed.href;
  }

  // Reject multi-word natural-language narratives (more than 2 spaces in a non-path identifier).
  const spaceCount = (value.match(/\s+/gu) ?? []).length;
  if (spaceCount > 2 || value.length > 512 && /\s/u.test(value)) {
    throw new Error("资源地址必须可定位或为紧凑标识（如域名、URL、本地路径、Bundle ID、设备/配置标识），不能是自然语言叙述。");
  }

  return value;
}
