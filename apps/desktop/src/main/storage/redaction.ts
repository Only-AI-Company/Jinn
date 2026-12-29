import { createEphemeralMasker, REDACTED_PLACEHOLDER_PATTERN, type SecretMasker } from "./secretMaskMap";

export { REDACTED_PLACEHOLDER_PATTERN, type SecretMasker } from "./secretMaskMap";

/**
 * What is shaped like a secret, and how it is masked in text: by name (`password=…`,
 * `"apiKey": "…"`), by header (`Authorization`, `Cookie`), by token shape. One rule for every way a
 * secret can leave — a notification, an approval card, a log line, what the model reads, spilled
 * output, the export — kept apart from the vault that stores the secrets (`vault.ts`), which adds
 * the stored values on top of it.
 *
 * Every masked value receives a deterministic ID-mapped placeholder (`[REDACTED:<KIND>_<8-base32>]`)
 * instead of a fixed `[REDACTED]`, so identical secrets stay correlatable and authorized local
 * boundaries can restore them safely when a scoped `SecretMasker` is supplied.
 */

const DEFAULT_MASKER: SecretMasker = createEphemeralMasker();
const ALREADY_REDACTED = /^\[REDACTED[^\]]*\]$/;

// Known secret shapes redacted from tool output even when they are not stored in the vault.
// Google OAuth tokens, AWS access keys, GitHub fine-grained PATs, standard 3-segment JWTs
// (header always starts `eyJ` in base64url), and PEM private key blocks.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bghp_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bya29\.[0-9A-Za-z\-_]+\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\bGOCSPX-[A-Za-z0-9_-]{16,}\b/g,
  /\bxai-[A-Za-z0-9_-]{20,}\b/g,
  // Other services' tokens, by the prefix each gives them and a length no word of prose has.
  /\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g,
  /\brk_live_[A-Za-z0-9]{20,}\b/g,
  /\bwhsec_[A-Za-z0-9]{20,}\b/g,
  /\bhf_[A-Za-z0-9]{30,}\b/g,
  /\bnvapi-[A-Za-z0-9_-]{40,}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bsk[-_](?:live|proj|test|dev)[-_][A-Za-z0-9_-]{16,}\b/g,
  // A webhook address is itself the credential: whoever has it can post as the person.
  /\bhooks\.slack\.com\/services\/[A-Za-z0-9/]{10,}/g,
  /\bdiscord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g,
];

const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

/** Redacts what is shaped like a key or a token, without knowing any stored secret: synchronous, for places that cannot wait. */
export function redactTokenShapes(text: string, mask: SecretMasker = DEFAULT_MASKER): string {
  if (!text) return text;
  let redacted = text;
  for (const pattern of SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, (matched) => mask("TOKEN", matched));
  }
  return redacted.replace(PEM_PRIVATE_KEY_PATTERN, (matched) => mask("PRIVATE_KEY", matched));
}

/**
 * Key names whose value is a secret: `password=…`, `"apiKey": "…"`, `密码：…`. Named in English and
 * in Chinese, since the person's own language is where a key is most often pasted. A header that is
 * all credential (`Authorization`, `Cookie`) is read whole, further down.
 */
const SECRET_KEY_NAME = "password|passwd|secret|token|credentials?|(?<!\\w)[\\w]+[_-][\\w]*key|api[_ -]?key|access[_-]?key|session(?:[_-]?id)?|basic[_-]?auth|sshpass|(?<!\\w)[\\w]+_(?:pwd|pass)(?![a-z])|密码|口令|密钥|令牌|授权码";

/**
 * Structural/identifier `*_key` names that are never secrets (`idempotency_key`, `source_key`,
 * `primary_key`, `cache_key`, `public_key`, etc.). Unknown or real secret keys (`api_key`,
 * `stripe_key`, `access_key`, `private_key`, `storage_key`) remain fail-closed and masked.
 */
const NON_SECRET_KEY_NAME =
  /^(?:[\w-]*[_-])?(?:idempotency|source|primary|foreign|cache|sort|partition|dedupe|dedup|decision|routing|object|record|run|lookup|unique|composite|business|group|bucket|index|map|table|column|row|node|item|entry|event|message|thread|public|hot|shortcut|modifier|function|translation|i18n|locale|react|component|cursor|shard|chunk)[_-]key$/i;

const SENSITIVE_KEY_QUALIFIER = /(?:secret|token|password|passwd|private|auth|api|access|cred)/i;

function isNonSecretStructuralKey(key: string): boolean {
  return NON_SECRET_KEY_NAME.test(key) && !SENSITIVE_KEY_QUALIFIER.test(key);
}

/** The names in the person's own language: a reason after one is not written in English words. */
const OWN_LANGUAGE_KEY = /^[密码口令密钥令牌授权码]+$/u;

/**
 * What says where a secret is kept rather than the secret: the vault, an environment variable, a
 * placeholder. Only when it is the whole value: until 2026-12-14 each shape was matched at the start
 * of the value alone, and `password=Safe$Day23` — a password with `$Day` inside it — was taken for a
 * reference and went through as it was.
 */
const REFERENCE_TO_A_SECRET =
  /^(?:(?:keychain|vault):[^\s"'<>]{1,120}|\$\{?[A-Za-z_][\w]*\}?|<[^<>\n]{1,60}>|\{\{[^{}\n]{1,60}\}\}|[A-Za-z_][\w]*%|(?:process\.env|os\.environ|import\.meta\.env)\.[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/u;

/** What is masked already, or is a setting and not a value — the whole of it, never a beginning like a mask's (`xxxxFictional4`). */
const NOT_A_VALUE = /^\*+$|^\[REDACTED[^\]]*\]$|^[xX•·…]{4,}$|^(?:true|false|null|none|nil|undefined|yes|no)$/u;

/**
 * Words that say what became of a secret, or what kind of thing it is, and are not it: `token:
 * expired`, `password field is required`, `the secret of`. Lower case alone; a word with a capital,
 * a digit or a sign in it is never one of them.
 */
const SAID_OF_A_SECRET = new Set(
  (
    "expired invalid missing incorrect wrong failed failure denied revoked locked changed updated reset rejected skipped pending disabled enabled unknown error " +
    "unset empty present valid masked hidden configured found leaked compromised required optional refresh refreshed rotation passed accepted " +
    "invalid_grant access_denied not_set read_only unauthorized unauthenticated auto default manual off on never always inherit uuid jwt opaque " +
    "string boolean number object array field name type prompt dialog box manager store file path variable header request response parameter argument " +
    "value count length size authentication authorization login the a an and or to for of in on with without from at by is was are has have had be been not no yes " +
    "can cannot must should will would do does did " +
    "async await sync function method const let var return export import class interface readonly public private protected static void promise " +
    "local remote global session thread task goal record result status state event action source target scope context config options params input output payload data"
  ).split(" "),
);

/**
 * Whether the word under such a name is the secret. Not when it says where the secret is kept
 * (`keychain:<name>`, `${DB_PASSWORD}`), is masked already, or is a setting (`true`, a count under
 * `token`; a number under a password is a PIN, and is masked). Set apart as a value — after `=`,
 * `:`, in quotes, after 是 — it is the secret unless it is one of the words that say what became of
 * it: until 2026-12-14 a value had to hold a digit or be twelve characters long to be masked, and
 * `password=Blue!Moon` and `{"apiKey":"BlueMoon"}` went through as they were. Only a space apart
 * (`password field is required`, `Invalid Password Entered`) the text is a sentence, and the word
 * is the secret only when it is shaped like one: a digit, a sign, a capital inside it, or twelve
 * characters.
 */
function isSecretValue(value: string, key: string, setApart: boolean): boolean {
  if (REFERENCE_TO_A_SECRET.test(value) || NOT_A_VALUE.test(value)) return false;
  if (OWN_LANGUAGE_KEY.test(key)) return true;
  if (/^\d+$/u.test(value)) return /^(?:password|passwd)$/i.test(key);
  if (setApart) return !/^[a-z_]{1,24}$/u.test(value) || !SAID_OF_A_SECRET.has(value);
  return /\d|[^\sa-zA-Z]|[A-Z]/.test(value.slice(1)) || value.length >= 12;
}

/**
 * A secret's name, then its value: `"apiKey": "BlueMoon"`, `password=hunter22`, `密码：…`. A quoted
 * value runs to its closing quote, spaces in it included; the quotes may be escaped, as they are in
 * a setting that holds JSON of its own (`{\"apiKey\":\"BlueMoon\"}`). Inside a double-quoted value an
 * escaped character is two (`Test\\Path123`, `a\/b`), so a value with a backslash in it is still
 * found — until 2026-12-14 such a value matched nothing — and the value is the shortest run to a
 * closing quote, so a quote escaped inside it does not end it. A name that is part of a path
 * (`/etc/passwd`) is not one; a name inside another (`GITHUB_TOKEN`, `DB_PASSWORD`) is.
 */
const SECRET_VALUE_PATTERN = new RegExp(
  String.raw`(?<![/\\])((?:${SECRET_KEY_NAME}))((?:\\?["']?\s*[:=：]\s*))(?:(\\?)"((?:[^"\n\\]|\\.){4,}?)(\\?)"|(\\?)'([^'\n\\]{4,})(\\?)'|(\[REDACTED[^\]]*\]|[^"'\s,;}\]]{4,}))`,
  "giu",
);

/** Headers that are the credential whole. */
const CREDENTIAL_HEADER = "(?:proxy-)?authorization|(?:set-)?cookie";

/** Where such a header starts, with the quote that may be around it. */
const CREDENTIAL_HEADER_START = new RegExp(String.raw`(?:["']?\b(?:${CREDENTIAL_HEADER})["']?\s*[:=：]\s*)`, "gi");

/**
 * Masks what such a header carries. The whole value is the credential — `Digest username="…",
 * response="…"` is several pieces — so it is masked to where the value ends. A quote right after
 * the colon opens the value (`"Authorization": "…"`); one right before the name is around the whole
 * header (`-H 'Authorization: …'`). With neither, the value runs to the end of the line, since it
 * may hold quotes of its own. What follows in the command stays readable, and a value that is a
 * reference to the vault is a name, and stays.
 */
function maskCredentialHeaders(text: string, mask: SecretMasker): string {
  let out = "";
  let copied = 0;
  CREDENTIAL_HEADER_START.lastIndex = 0;
  for (let match = CREDENTIAL_HEADER_START.exec(text); match !== null; match = CREDENTIAL_HEADER_START.exec(text)) {
    const start = match.index;
    const value = start + match[0].length;
    const rest = text.slice(value);
    if (/^(?:["']?(?:keychain|vault):|["']?\[REDACTED[^\]]*\])/i.test(rest)) continue;
    const afterColon = text[value];
    const beforeName = text[start];
    const isQuote = (ch: string | undefined): ch is string => ch === "'" || ch === '"';
    const closing = isQuote(afterColon) ? afterColon : isQuote(beforeName) ? beforeName : null;
    const quoted = closing === null ? -1 : text.indexOf(closing, value + (closing === afterColon ? 1 : 0));
    const lineEnd = rest.search(/\n/);
    const end = quoted !== -1 ? quoted : lineEnd === -1 ? text.length : value + lineEnd;
    // Preserve an opening quote right after `:` when matched by a closing quote (`"Authorization": "…"`),
    // so JSON stays valid and round-trip restoration reproduces the exact original string.
    const valueStart = isQuote(afterColon) && quoted !== -1 ? value + 1 : value;
    const rawValue = text.slice(valueStart, end);
    if (!rawValue || ALREADY_REDACTED.test(rawValue)) continue;
    out += `${text.slice(copied, valueStart)}${mask("HEADER", rawValue)}`;
    copied = end;
  }
  return copied === 0 ? text : `${out}${text.slice(copied)}`;
}

/** Redacts secrets by name and by shape; for a preview shown before anything can be looked up. */
export function redactLikelySecrets(text: string, mask: SecretMasker = DEFAULT_MASKER): string {
  if (!text) return text;
  // A word of letters alone under twenty characters is prose ("authentication", "Authorization"), not a key.
  const isProseWord = (word: string): boolean => /^[A-Za-z]+$/u.test(word) && word.length < 20;
  return redactTokenShapes(
    maskCredentialHeaders(text, mask)
      // `Basic …` is a credential under any header name (`X-Auth`, `auth`). It is twelve characters
      // or more, and not a word of prose: a number or a `=` in it, a capital inside it (`dXNlcjpwYXNz`
      // is `user:pass`), or sixteen characters. "Basic settings" and "Basic authentication is off"
      // are words.
      .replace(/\b(Basic)\s+([A-Za-z0-9+/=]*[A-Z0-9=][A-Za-z0-9+/=]*)/g, (match, scheme: string, value: string) =>
        value.length >= 12 && (/[0-9=]/u.test(value) || value.length >= 16 || !/^[A-Z]?[a-z]+$/u.test(value))
          ? `${scheme} ${mask("CREDENTIAL", value)}`
          : match,
      )
      // `Bearer …`: the scheme is a word, the secret is what follows it, whatever its case (until
      // 2026-12-14 a small `bearer` kept its token, with the scheme masked). A word that is not
      // a token — no number or dot in it and under twelve characters — is prose ("bearer bonds"),
      // and so is one of letters alone however long up to twenty ("bearer authentication is off").
      .replace(/\b(bearer)\s+([A-Za-z0-9._~+/=-]{4,})/gi, (match, scheme: string, token: string) =>
        !isProseWord(token) && (/\d|\./u.test(token) || token.length >= 12) ? `${scheme} ${mask("CREDENTIAL", token)}` : match,
      )
      // A password on the command line of the programs that take one that way.
      .replace(/(\bsshpass\s+-p\s*)(["']?)([^"'\s]+)/g, (match, head: string, quote: string, value: string) =>
        ALREADY_REDACTED.test(value) ? match : `${head}${quote}${mask("CREDENTIAL", value)}`,
      )
      .replace(/(\bmysql(?:admin|dump|import)?\b[^|;&\n]*?\s-p)(["']?)([^"'\s]+)(?=["']?(?:\s|$))/g, (match, head: string, quote: string, value: string) =>
        ALREADY_REDACTED.test(value) ? match : `${head}${quote}${mask("CREDENTIAL", value)}`,
      )
      // A password set apart by a space alone (a line of a netrc file): `password hunter22`; or by 是 / 为 after a name in the person's language: `密码是…`.
      .replace(/((?:\bpassword|\bpasswd|密码|口令|密钥|令牌)(?:\s+|[是为]\s*)["']?)([^\s"']{4,})/giu, (match, head: string, value: string) =>
        isSecretValue(value, "password", /[是为]/u.test(head)) ? `${head}${mask("CREDENTIAL", value)}` : match,
      )
      // `curl -u user:password`, also with its value written after it (`-uadmin:hunter22`), and a cookie given as one word.
      .replace(/((?:^|\s)(?:-u|--user|--proxy-user)(?:=|\s+|(?=[^=\s]))["']?)([^"'\s]*:[^"'\s]*)/g, (match, head: string, value: string) =>
        ALREADY_REDACTED.test(value) ? match : `${head}${mask("CREDENTIAL", value)}`,
      )
      .replace(/((?:^|\s)(?:-b|--cookie)(?:=|\s+|(?=[^=\s]))["']?)([^"'\s]*=[^"'\s]*)/g, (match, head: string, value: string) =>
        ALREADY_REDACTED.test(value) ? match : `${head}${mask("CREDENTIAL", value)}`,
      )
      // A user name and a password written into an address. The user name may be left out (`redis://:hunter22@host`).
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/@:]*:[^\s@/]+)@/gi, (match, scheme: string, creds: string) =>
        ALREADY_REDACTED.test(creds) ? match : `${scheme}${mask("CREDENTIAL", creds)}@`,
      )
      // In a query string: a key, a signature, a code. A count, a language or the name of a key on
      // the keyboard is none of them (`?code=200`, `&code=en`, `&key=ArrowUp`).
      .replace(/([?&](?:amp;)?(?:key|code|sas)=)([^&\s"'<>#\\]+)/gi, (match, head: string, value: string) =>
        ALREADY_REDACTED.test(value) || /^\d{1,6}$/u.test(value) || /^[A-Za-z]{1,11}$/u.test(value)
          ? match
          : `${head}${mask("CREDENTIAL", value)}`,
      )
      .replace(/([?&](?:amp;)?(?:sig|signature|apikey|access_token|refresh_token|client_secret)=)([^&\s"'<>#\\]+)/gi, (match, head: string, value: string) =>
        ALREADY_REDACTED.test(value) ? match : `${head}${mask("CREDENTIAL", value)}`,
      )
      .replace(
        SECRET_VALUE_PATTERN,
        (
          match,
          key: string,
          separator: string,
          double: string,
          value: string | undefined,
          doubleEnd: string,
          single: string,
          singleValue: string | undefined,
          singleEnd: string,
          bare: string | undefined,
        ) => {
          // Which of the three was matched is told by its value group; a backslash group takes part in
          // every match, empty when there is none.
          const written = value ?? singleValue ?? bare;
          if (written === undefined) return match;
          if (isNonSecretStructuralKey(key)) return match;
          const open = value !== undefined ? `${double}"` : singleValue !== undefined ? `${single}'` : null;
          const close = value !== undefined ? `${doubleEnd}"` : singleValue !== undefined ? `${singleEnd}'` : "";
          if (!isSecretValue(written, key, true)) return match;
          const placeholder = mask("VALUE", written);
          // The quotes stay, escaped as they were, so that what was a setting in JSON is still one.
          return open === null ? `${key}${separator}${placeholder}` : `${key}${separator}${open}${placeholder}${close}`;
        },
      ),
    mask,
  );
}
