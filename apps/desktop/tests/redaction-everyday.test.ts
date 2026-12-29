import { describe, expect, it } from "vitest";
import { redactLikelySecrets } from "../src/main/storage/redaction";

/**
 * Secrets in the shapes a command, a connection string or a line of the person's own language
 * writes them in (until 2026-12-14 each of the first group came back as it was written), and words
 * that are not secrets (until 2026-12-14 each of the second group came back masked).
 */

describe("a secret by how it is written", () => {
  it("is masked in a connection string, on a command line and after a name in the person's language", () => {
    const secrets = ["hunter22", "abc123def456", "S3cret!"];
    const masked = [
      "REDIS_URL=redis://:hunter22@redis.example.com:6379/0",
      "mysql -u root -p'hunter22'",
      "curl -uadmin:hunter22 https://api.example.com/",
      "curl -bsid=abc123def456 https://example.com/",
      "SSHPASS=hunter22 ssh root@10.0.0.5",
      "MYSQL_PWD=hunter22 mysql -u root",
      "DB_PASS=hunter22",
      "密码是abc123def456",
      "密钥 abc123def456",
      "密钥为abc123def456",
      "口令是abc123def456",
      "令牌 abc123def456",
      "token gho_abcdefghijklmnopqrstuvwxyz012345",
      "key: rk_live_abcdefghijklmnopqrst",
      "Authorization: Basic YWRtaW46aHVudGVyMjI=",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sgnature",
    ];
    for (const text of masked) {
      const out = redactLikelySecrets(text);
      expect(out, text).toContain("[REDACTED");
      for (const secret of secrets) expect(out, text).not.toContain(secret);
    }
  });

  it("leaves words that only look like one", () => {
    const prose = [
      "This API uses Basic Authentication.",
      "See the Basic Configuration section",
      "bearer authentication is disabled",
      "const token = process.env.TOKEN;",
      "GET /search?code=200",
      "https://example.com/?hl=en&code=en",
      "keymap: key=ArrowUp",
      "PWD=/Users/demo/code/Jinn",
    ];
    for (const text of prose) expect(redactLikelySecrets(text), text).toBe(text);
  });
});
