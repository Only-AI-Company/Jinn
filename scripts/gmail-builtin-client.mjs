#!/usr/bin/env node
/**
 * Writes the Google OAuth client a packaged Jinn build carries, so connecting Gmail is one
 * sign-in and nobody meets Google Cloud Console. The values come from the environment, never
 * from the repository; the generated file is gitignored and travels inside the package.
 *
 *   JINN_GMAIL_CLIENT_ID=... JINN_GMAIL_CLIENT_SECRET=... pnpm gmail:builtin-client
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The values come from the environment or from the client_secret JSON Google downloads
 * (JINN_GMAIL_CLIENT_JSON), never from the repository. The generated file is gitignored and
 * travels inside the package, so a release connects with one click.
 */
const jsonPath = (process.env.JINN_GMAIL_CLIENT_JSON ?? "").trim();
let clientId = (process.env.JINN_GMAIL_CLIENT_ID ?? "").trim();
let clientSecret = (process.env.JINN_GMAIL_CLIENT_SECRET ?? "").trim();

if (jsonPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(jsonPath, "utf8"));
  } catch (error) {
    console.error(`读不了 ${jsonPath}：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  const installed = parsed?.installed;
  const web = parsed?.web;
  const block = installed ?? web;
  if (!block || typeof block !== "object") {
    console.error("这个 JSON 不是 Google OAuth 客户端文件（缺少 installed/web 段）。");
    process.exit(1);
  }
  if (!installed && web) {
    console.error(
      "这是一个 Web application 客户端。Jinn 的 loopback 回调使用随机端口，需要 Desktop app 客户端；" +
        "请在 Google Auth Platform 把 Application type 改为 Desktop app 后重新下载 JSON。",
    );
    process.exit(1);
  }
  clientId = typeof block.client_id === "string" ? block.client_id.trim() : "";
  clientSecret = typeof block.client_secret === "string" ? block.client_secret.trim() : "";
}

if (!clientId) {
  console.error(
    "缺少 Google 客户端。请设置 JINN_GMAIL_CLIENT_JSON（下载的 client_secret JSON 路径）" +
      " 或 JINN_GMAIL_CLIENT_ID 和 JINN_GMAIL_CLIENT_SECRET。",
  );
  process.exit(1);
}

const target = fileURLToPath(
  new URL("../packages/pi-ext-gmail/src/builtin-client.json", import.meta.url),
);
writeFileSync(target, `${JSON.stringify({ clientId, clientSecret }, null, 2)}\n`, { mode: 0o600 });
chmodSync(target, 0o600);
console.log(`已写入 ${target}（该文件已被 .gitignore 忽略，不会进仓库）。重新打包后生效。`);
