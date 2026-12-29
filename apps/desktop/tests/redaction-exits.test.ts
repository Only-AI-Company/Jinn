import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER_PATTERN, redactLikelySecrets } from "../src/main/storage/redaction";
import { KeychainVault } from "../src/main/storage/vault";
import { resolveJinnPaths } from "../src/main/storage/paths";
import { cleanupTempDirs, createTestCipher, makeTempDir } from "./helpers/vaultTestKit";
import { expectNoSyntheticSecret, SYNTHETIC_TEXT } from "./helpers/redactionSamples";

/**
 * A value written under a secret's name is the secret, whatever it is made of. Until 2026-12-14 it
 * was masked only if it held a digit or was twelve characters long — so that a reason would stay
 * readable — and `password=Blue!Moon` and `{"apiKey":"BlueMoon"}` went through as they were. And
 * the two ways out did not mask the same things: what reaches the model and spilled output knew
 * only the stored values and a few token shapes, so with an empty vault `Authorization: …`,
 * `Cookie: …` and `password=…` passed there while a notification was masked.
 */

afterEach(cleanupTempDirs);

describe("a value written under a secret's name", () => {
  it("is masked whatever it is made of, in every way it is written", () => {
    const masked: readonly (readonly [string, string])[] = [
      ["password=Blue!Moon", "password=<ID>"],
      ['{"apiKey":"BlueMoon"}', '{"apiKey":"<ID>"}'],
      ["PASSWORD=hunter", "PASSWORD=<ID>"],
      ["api_key = 'short'", "api_key = '<ID>'"],
      ['"password": "correct horse battery staple"', '"password": "<ID>"'],
      ["password: bluemoon", "password: <ID>"],
      ["GITHUB_TOKEN=not-a-real-token", "GITHUB_TOKEN=<ID>"],
      ["DB_PASSWORD=hunter", "DB_PASSWORD=<ID>"],
      ["密码：BlueMoon", "密码：<ID>"],
      ["token=BlueMoon", "token=<ID>"],
      ["支付密码：483920", "支付密码：<ID>"],
      // Until 2026-12-14 a password with a variable-like piece in it (`$Day`) was taken for a
      // reference, one beginning like a mask (`xxxx`) for a mask, and a JSON value with a backslash
      // in it matched nothing: all three went through as they were.
      ["password=Safe$Day23", "password=<ID>"],
      ["password=xxxxFictional4", "password=<ID>"],
      ['{"password":"Test\\\\Path123"}', '{"password":"<ID>"}'],
      ['{"password":"ab\\"cd12"}', '{"password":"<ID>"}'],
      ['{\\"password\\":\\"Safe$Day23\\"}', '{\\"password\\":\\"<ID>\\"}'],
    ];
    for (const [text, expected] of masked) {
      const actual = redactLikelySecrets(text);
      expect(actual, text).not.toContain("[REDACTED]");
      expect(actual.replace(REDACTED_PLACEHOLDER_PATTERN, "<ID>"), text).toBe(expected);
    }
  });

  it("is left when it says where the secret is kept, is a setting, or the text is a sentence", () => {
    const unchanged = [
      // Where it is kept.
      "password: <your-password>",
      "PASSWORD=${DB_PASSWORD}",
      "OPENAI_API_KEY=keychain:openai_api_key",
      "token: process.env.GITHUB_TOKEN",
      // A setting or a count.
      '{"has_secret": true}',
      "token: 1234",
      "TOKEN=auto",
      "max_tokens=4096",
      "token: none",
      // A sentence.
      "token: expired",
      "token: invalid_grant",
      "password: must be at least 8 characters",
      "password field is required",
      "Invalid Password Entered",
      "the password is stored in the keychain",
      "cat: /etc/passwd: Permission denied",
    ];
    for (const text of unchanged) expect(redactLikelySecrets(text), text).toBe(text);
  });
});

describe("the two ways a secret can leave", () => {
  it("mask the same things, with a vault that holds nothing", async () => {
    const homeDir = makeTempDir("jinn-redaction-");
    const paths = resolveJinnPaths({ homeDir, userDataDir: join(homeDir, "data") });
    const vault = new KeychainVault(paths.secretsFile, createTestCipher());
    const text = [
      "Authorization: Basic dXNlcjpwYXNz",
      "Cookie: session=abc123def456",
      'password=Blue!Moon {"apiKey":"BlueMoon"}',
      '{"host":"db","password":"hunter22","port":5432}',
      "token: expired",
    ].join("\n");
    const out = await vault.redactSecrets(text);
    for (const secret of ["dXNlcjpwYXNz", "abc123def456", "Blue!Moon", "BlueMoon", "hunter22"]) expect(out, secret).not.toContain(secret);
    // A setting in JSON is still one after masking, and a reason is still readable.
    const parsedRow = JSON.parse(out.split("\n")[3]!) as { host: string; password: string; port: number };
    expect(parsedRow.host).toBe("db");
    expect(parsedRow.port).toBe(5432);
    expect(parsedRow.password).toMatch(/^\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    expect(out.split("\n")[4]).toBe("token: expired");
    expect(out.replace(REDACTED_PLACEHOLDER_PATTERN, "<ID>")).toBe(
      redactLikelySecrets(text).replace(REDACTED_PLACEHOLDER_PATTERN, "<ID>"),
    );
    // The same synthetic secrets as every other way out: a log line and what the model reads both
    // go through here.
    expectNoSyntheticSecret(await vault.redactSecrets(SYNTHETIC_TEXT), "a log line or what the model reads");
    expect(await vault.redactSecrets(SYNTHETIC_TEXT)).toContain("token: expired");

    // Structural identifiers stay readable while sensitive *_key variants remain fail-closed.
    const keyBoundaryInput = JSON.stringify({
      idempotency_key: "idem-20261218-abc123",
      cache_key: "v2:leads:page-1",
      api_key: "sk-live-boundary-secret-999",
      secret_cache_key: "SecretCacheValue1234",
    });
    const keyBoundaryOut = JSON.parse(await vault.redactSecrets(keyBoundaryInput, "thr-boundary")) as Record<
      string,
      string
    >;
    expect(keyBoundaryOut.idempotency_key).toBe("idem-20261218-abc123");
    expect(keyBoundaryOut.cache_key).toBe("v2:leads:page-1");
    expect(keyBoundaryOut.api_key).toMatch(/^\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
    // Nothing is stored in this vault, so this is a value matched by its name — `VALUE`, as above —
    // and not a stored secret (`SECRET`). What matters is that the qualifier keeps it from being
    // read as the structural `cache_key`.
    expect(keyBoundaryOut.secret_cache_key).toMatch(/^\[REDACTED:VALUE_[a-z2-7]{8}\]$/);
  });
});
