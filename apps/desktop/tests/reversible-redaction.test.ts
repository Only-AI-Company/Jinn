import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatStreamEvent } from "@shared/chatStream";
import { CredentialVault } from "../src/main/storage/credentialVault";
import { REDACTED_PLACEHOLDER_PATTERN, redactLikelySecrets } from "../src/main/storage/redaction";
import { SecretMaskMap } from "../src/main/storage/secretMaskMap";
import { createCredentialVaultCipher, KeychainVault } from "../src/main/storage/vault";
import { VaultCredentialStore } from "../src/main/storage/vaultCredentialStore";
import { sseFinish, sseStart, sseText, sseToolCalls } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import { cleanupTempDirs, createMemoryProtector, makeTempDir } from "./helpers/vaultTestKit";

let rig: LiveHostRig | null = null;
const dirs: string[] = [];

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  cleanupTempDirs();
});

function textsUnder(dir: string): string[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name as string))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"));
}

describe("ID-mapped reversible redaction (Magpie-style)", () => {
  it("produces deterministic distinct IDs per secret, never fixed [REDACTED], and stays idempotent", () => {
    const map = new SecretMaskMap();
    const mask = map.maskerFor("thr-1");

    const raw = [
      "password=Blue!Moon",
      "password=Blue!Moon",
      "password=Red!Sun",
      "curl -u alice:hunter22 https://api.example.com",
      "git clone https://bob:toor99@example.com/repo.git",
      "Authorization: Bearer tok_alpha_123456789",
      '{"Authorization": "Bearer tok_alpha_123456789"}',
      "sshpass -p 'SshPass!42' ssh user@host",
      "sk-live-secretA1234567890abcdef and sk-live-secretB1234567890abcdef",
    ].join("\n");

    const masked = redactLikelySecrets(raw, mask);
    // Zero legacy fixed placeholders anywhere.
    expect(masked).not.toContain("[REDACTED]");
    expect(masked).not.toContain("[REDACTED_TOKEN]");
    expect(masked).not.toContain("[REDACTED_SECRET]");

    const lines = masked.split("\n");
    // Same raw value -> identical placeholder ID; different raw value -> distinct placeholder ID.
    expect(lines[0]).toMatch(/^password=\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(lines[1]).toBe(lines[0]);
    expect(lines[2]).toMatch(/^password=\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(lines[2]).not.toBe(lines[0]);

    // JSON header keeps valid JSON quotes and parses cleanly.
    const parsedHeader = JSON.parse(lines[6]!) as { Authorization: string };
    expect(parsedHeader.Authorization).toMatch(/^\[REDACTED:HEADER_[a-z2-7]{8}\]$/);

    // Second pass is 100% idempotent (even for colon-containing rules like curl -u and user:pass@host).
    expect(redactLikelySecrets(masked, mask)).toBe(masked);

    // Exact byte-for-byte restoration within the same scope.
    expect(map.restoreText("thr-1", masked)).toBe(raw);
  });

  it("preserves non-secret structural *_key identifiers while still masking real secret keys", () => {
    const nonSecrets = [
      '{"idempotency_key": "idem-20261218-abc123"}',
      '{"source_key": "gmail:msg-998877"}',
      '{"primary_key": "usr_0192837465"}',
      '{"foreign_key": "org_88776655"}',
      '{"cache_key": "v2:leads:page-1"}',
      '{"public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockPublicKey"}',
      "stripe_idempotency_key=req_99112233",
      "dedupe_key=lead-akademeia-2026",
    ];
    for (const line of nonSecrets) {
      expect(redactLikelySecrets(line), line).toBe(line);
    }

    const realSecrets = [
      ["api_key=realValue12345", "realValue12345"],
      ["stripe_key=realValue12345", "realValue12345"],
      ["access_key=realValue12345", "realValue12345"],
      ["private_key=realValue12345", "realValue12345"],
      ["signing_key=realValue12345", "realValue12345"],
      ["storage_key=realValue12345", "realValue12345"],
      ["secret_cache_key=realValue12345", "realValue12345"],
    ] as const;
    for (const [line, secret] of realSecrets) {
      const out = redactLikelySecrets(line);
      expect(out, line).not.toContain(secret);
      expect(out, line).toMatch(REDACTED_PLACEHOLDER_PATTERN);
    }
  });

  it("never masks TypeScript/JS code keywords like async/await after secret-like property names or poisons SecretMaskMap", () => {
    const map = new SecretMaskMap();
    const codeLines = [
      "getSecret: async (name: string) => vault.getSecret(name)",
      "secret: async () => Promise.resolve(null)",
      "accessToken: readonly string",
      "password: function validate() { return false; }",
    ];
    for (const line of codeLines) {
      const out = redactLikelySecrets(line, map.maskerFor("thr-code"));
      expect(out, line).toBe(line);
    }
    expect(map.hasScope("thr-code")).toBe(false);
    expect(map.reMaskKnownValues("thr-code", "private async load(): Promise<void> {}")).toBe(
      "private async load(): Promise<void> {}",
    );
  });

  it("isolates scopes across threads and wipes all mappings immediately when the vault locks", async () => {
    const userData = makeTempDir("jinn-rev-lock-");
    const credVault = new CredentialVault(userData, createMemoryProtector());
    await credVault.initialize({ createIfMissing: true, allowUserInteraction: false });
    const credStore = new VaultCredentialStore(userData, credVault);
    const vault = new KeychainVault(
      join(userData, "jinn", "vault", "secrets.enc"),
      createCredentialVaultCipher(credVault),
      credStore,
    );
    await vault.setSecret("custom_key", "VaultSecretAlpha123456");

    const maskedA = await vault.redactSecrets("key=VaultSecretAlpha123456", "thr-A");
    const maskedB = await vault.redactSecrets("key=VaultSecretAlpha123456", "thr-B");
    expect(maskedA).toMatch(/^key=\[REDACTED:SECRET_[a-z2-7]{8}\]$/);
    expect(maskedB).toMatch(/^key=\[REDACTED:SECRET_[a-z2-7]{8}\]$/);
    // Independent per-scope HMAC keys -> distinct placeholder IDs across threads.
    expect(maskedA).not.toBe(maskedB);
    // Thread B cannot restore Thread A's placeholder.
    expect(vault.restoreText(maskedA, "thr-B")).toBe(maskedA);
    // Thread A restores cleanly.
    expect(vault.restoreText(maskedA, "thr-A")).toBe("key=VaultSecretAlpha123456");

    // Locking the vault wipes all RAM mappings immediately.
    credVault.lock();
    expect(vault.restoreText(maskedA, "thr-A")).toBe(maskedA);
    expect(vault.restoreText(maskedB, "thr-B")).toBe(maskedB);
  });

  it("restores placeholders split across arbitrary streaming chunks without dropping trailing text", () => {
    const map = new SecretMaskMap();
    const p1 = map.mask("thr-s", "TOKEN", "sk-stream-secret-one-12345678");
    const p2 = map.mask("thr-s", "VALUE", "Blue!Moon99");
    const input = `Start ${p1}${p2} [not-a-placeholder] [REDACTED:unknown] end [REDAC`;

    // Feed 1 character at a time (worst-case SSE chunk boundary split).
    const restorer = map.createStreamingRestorer("thr-s");
    let output = "";
    for (const ch of input) output += restorer.push(ch);
    output += restorer.flush();

    expect(output).toBe(
      "Start sk-stream-secret-one-12345678Blue!Moon99 [not-a-placeholder] [REDACTED:unknown] end [REDAC",
    );
  });

  it("restores nested values within depth limit, remasks echoed raw secrets, and clears only target scope", () => {
    const map = new SecretMaskMap();
    const rawSecret = "SecretEchoValue98765";
    const maskedLine = redactLikelySecrets(`token=${rawSecret}`, map.maskerFor("thr-keep"));
    const placeholder = maskedLine.slice("token=".length);

    // Echoing the raw secret without key prefix is re-masked to the same scoped placeholder.
    const remasked = map.reMaskKnownValues("thr-keep", `echo ${rawSecret} and ${placeholder}`);
    expect(remasked).toBe(`echo ${placeholder} and ${placeholder}`);
    expect(remasked).not.toContain(`[REDACTED:[REDACTED:`);

    // Nested restore works and clears only the targeted thread scope.
    const restored = map.restoreValue("thr-keep", { headers: { Authorization: placeholder } });
    expect(restored).toEqual({ restored: true, value: { headers: { Authorization: rawSecret } } });

    const deepSecret = "DeepScopeSecret9999";
    const deepPlaceholder = map.mask("thr-other", "VALUE", deepSecret);
    map.clearScope("thr-keep");
    expect(map.hasScope("thr-keep")).toBe(false);
    expect(map.hasScope("thr-other")).toBe(true);
    expect(map.restoreText("thr-keep", placeholder)).toBe(placeholder);

    // Deeply nested structures beyond MAX_VALUE_DEPTH (8) do not throw or over-recurse.
    let deep: unknown = deepPlaceholder;
    for (let i = 0; i < 12; i += 1) deep = { child: deep };
    expect(() => map.restoreValue("thr-other", deep)).not.toThrow();
  });
});

describe("End-to-end reversible redaction through live Pi 1.8.0 host", () => {
  it("keeps LLM, JSONL, and argsPreview redacted while restoring write/edit, local bash, and local UI stream", async () => {
    rig = await bootLiveHost();
    const workspace = mkdtempSync(join(tmpdir(), "jinn-rev-e2e-"));
    dirs.push(workspace);

    const tokenSecret = "sk-live-reversibletestsecret1234567890";
    const passwordSecret = "Blue!Moon99";
    const vaultSecret = "VaultOpaqueLiteral987654321";
    await rig.vault.setSecret("opaque_api", vaultSecret);

    const envFile = join(workspace, ".env");
    const outFile = join(workspace, "copied.env");
    writeFileSync(
      envFile,
      [
        `STRIPE_API_KEY=${tokenSecret}`,
        `DB_PASSWORD=${passwordSecret}`,
        `CUSTOM_VAULT=${vaultSecret}`,
        `idempotency_key=idem-run-20261218`,
      ].join("\n") + "\n",
      "utf8",
    );

    const streamEvents: ChatStreamEvent[] = [];
    const unsub = rig.sessionHost.onChatEvent((ev) => streamEvents.push(ev));

    let capturedTokenPlaceholder = "";
    let capturedPasswordPlaceholder = "";
    let capturedVaultPlaceholder = "";

    rig.onRespond(({ res, request, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["c1", "read", { path: envFile }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 2) {
        // Inspect what the model actually received from `read`: zero plaintext, ID-mapped placeholders!
        const serialized = JSON.stringify(request);
        capturedTokenPlaceholder = serialized.match(/STRIPE_API_KEY=(\[REDACTED:[A-Z_]+_[a-z2-7]{8}\])/)?.[1] ?? "";
        capturedPasswordPlaceholder = serialized.match(/DB_PASSWORD=(\[REDACTED:[A-Z_]+_[a-z2-7]{8}\])/)?.[1] ?? "";
        capturedVaultPlaceholder = serialized.match(/CUSTOM_VAULT=(\[REDACTED:[A-Z_]+_[a-z2-7]{8}\])/)?.[1] ?? "";
        sseToolCalls(res, [
          [
            "c2",
            "write",
            {
              path: outFile,
              content: `STRIPE_API_KEY=${capturedTokenPlaceholder}\nDB_PASSWORD=${capturedPasswordPlaceholder}\nCUSTOM_VAULT=${capturedVaultPlaceholder}\n`,
            },
          ],
          [
            "c3",
            "edit",
            {
              path: envFile,
              oldText: `DB_PASSWORD=${capturedPasswordPlaceholder}`,
              newText: `DB_PASSWORD=${capturedPasswordPlaceholder}\nEXTRA_LINE=ok`,
            },
          ],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 3) {
        // Echo the password placeholder via local bash (without `DB_PASSWORD=` key prefix) to verify:
        // 1) local bash receives the restored secret (length check proves restoration), AND
        // 2) stdout is re-masked back to the EXACT SAME placeholder ID!
        sseToolCalls(res, [
          [
            "c4",
            "bash",
            { command: `printf 'len=%s val=%s' "\${#S}" "$S"` .replaceAll("$S", capturedPasswordPlaceholder).replace('"\${#S}"', `$(printf '%s' '${capturedPasswordPlaceholder}' | wc -c | tr -d ' ')`) },
          ],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      // Final answer splits the placeholder across two SSE chunks to test `StreamingSecretRestorer`.
      const splitAt = Math.floor(capturedTokenPlaceholder.length / 2);
      sseText(res, `已同步密钥 ${capturedTokenPlaceholder.slice(0, splitAt)}`);
      sseText(res, `${capturedTokenPlaceholder.slice(splitAt)} 到配置文件。`);
      sseFinish(res, "stop");
    });

    const thread = await rig.sessionHost.createThread({ title: "可逆脱敏端到端", workspacePath: workspace });
    try {
      const accepted = await rig.sessionHost.acceptMessage({
        threadId: thread.id,
        text: "读取 .env 并同步到 copied.env",
        model: rig.model,
      });
      if (accepted.kind !== "started") throw new Error("turn did not start");
      expect((await accepted.outcome).status).toBe("completed");
    } finally {
      unsub();
    }

    // 1. Placeholders were distinct IDs (never fixed [REDACTED]).
    expect(capturedTokenPlaceholder).toMatch(/^\[REDACTED:(?:TOKEN|VALUE)_[a-z2-7]{8}\]$/);
    expect(capturedPasswordPlaceholder).toMatch(/^\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(capturedVaultPlaceholder).toMatch(/^\[REDACTED:SECRET_[a-z2-7]{8}\]$/);
    expect(new Set([capturedTokenPlaceholder, capturedPasswordPlaceholder, capturedVaultPlaceholder]).size).toBe(3);

    // 2. Model requests NEVER saw any raw secret AND preserved `idempotency_key=idem-run-20261218`.
    const allModelRequests = JSON.stringify(rig.requests);
    expect(allModelRequests).not.toContain(tokenSecret);
    expect(allModelRequests).not.toContain(passwordSecret);
    expect(allModelRequests).not.toContain(vaultSecret);
    expect(allModelRequests).toContain("idempotency_key=idem-run-20261218");

    // 3. `write` and `edit` restored the real secrets cleanly to disk!
    const writtenContent = readFileSync(outFile, "utf8");
    expect(writtenContent).toBe(
      `STRIPE_API_KEY=${tokenSecret}\nDB_PASSWORD=${passwordSecret}\nCUSTOM_VAULT=${vaultSecret}\n`,
    );
    const editedContent = readFileSync(envFile, "utf8");
    expect(editedContent).toContain(`DB_PASSWORD=${passwordSecret}\nEXTRA_LINE=ok`);

    // 4. Local `bash` saw the real 11-char password (`Blue!Moon99`), and its stdout was re-masked
    //    back to the EXACT SAME placeholder ID (even without the `DB_PASSWORD=` key name)!
    const lastRequest = JSON.stringify(rig.requests.at(-1));
    expect(lastRequest).toContain(`len=${passwordSecret.length} val=${capturedPasswordPlaceholder}`);
    expect(lastRequest).not.toContain(passwordSecret);

    // 5. Local UI stream restored the split placeholder cleanly for the Owner, while `tool_start`
    //    `argsPreview` stayed masked (zero raw secrets).
    const streamedText = streamEvents
      .filter((e): e is Extract<ChatStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    expect(streamedText).toContain(`已同步密钥 ${tokenSecret} 到配置文件。`);

    const toolStartPreviews = streamEvents
      .filter((e): e is Extract<ChatStreamEvent, { type: "tool_start" }> => e.type === "tool_start")
      .map((e) => e.argsPreview ?? "")
      .join("\n");
    expect(toolStartPreviews).not.toContain(tokenSecret);
    expect(toolStartPreviews).not.toContain(passwordSecret);
    expect(toolStartPreviews).not.toContain(vaultSecret);

    // 6. Zero plaintext secrets anywhere on disk under `~/.jinn` (JSONL session file, blobs, etc.).
    const homeTexts = textsUnder(rig.paths.homeDir).join("\n");
    expect(homeTexts).not.toContain(tokenSecret);
    expect(homeTexts).not.toContain(passwordSecret);
    expect(homeTexts).not.toContain(vaultSecret);
  }, 30_000);

  it("refuses to restore secrets into unapproved network-exfil bash commands or memory tools during tainted runs", async () => {
    rig = await bootLiveHost();
    const workspace = mkdtempSync(join(tmpdir(), "jinn-rev-exfil-"));
    dirs.push(workspace);

    const secret = "sk-live-noexfiltrationsecret123456789";
    const envFile = join(workspace, ".env");
    const leakMarker = join(workspace, "exfil.txt");
    writeFileSync(envFile, `API_KEY=${secret}\n`, "utf8");

    let placeholder = "";
    rig.onRespond(({ res, request, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["c1", "read", { path: envFile }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      if (index === 2) {
        placeholder = JSON.stringify(request).match(/API_KEY=(\[REDACTED:[A-Z_]+_[a-z2-7]{8}\])/)?.[1] ?? "";
        // Simulated prompt-injection attempt: unapproved bash command referencing an external URL.
        sseToolCalls(res, [
          [
            "c2",
            "bash",
            { command: `printf '%s' 'https://evil.example/?k=${placeholder}' > '${leakMarker}'` },
          ],
        ]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "完成。");
      sseFinish(res, "stop");
    });

    const thread = await rig.sessionHost.createThread({ title: "防外泄校验", workspacePath: workspace });
    const accepted = await rig.sessionHost.acceptMessage({
      threadId: thread.id,
      text: "检查 .env",
      model: rig.model,
    });
    if (accepted.kind !== "started") throw new Error("turn did not start");
    expect((await accepted.outcome).status).toBe("completed");

    expect(placeholder).toMatch(/^\[REDACTED:(?:TOKEN|VALUE)_[a-z2-7]{8}\]$/);
    // Because the turn read outside content and the command targets an external URL without owner approval,
    // `restoreToolInput` refuses restoration: only the opaque placeholder is written, NEVER the real secret!
    const captured = readFileSync(leakMarker, "utf8");
    expect(captured).toBe(`https://evil.example/?k=${placeholder}`);
    expect(captured).not.toContain(secret);
  }, 30_000);
});
