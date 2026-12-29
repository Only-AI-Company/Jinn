#!/usr/bin/env node
/**
 * The fast part of the commit gate: inspect only what is staged.
 *
 * The slow gates (typecheck/build/test/smoke) run in the pre-push hook. This one catches the
 * things a test suite cannot: a release bundle or an acceptance artifact slipping into the index,
 * a local settings file, or a TypeScript escape hatch the project forbids.
 */
import { execFileSync } from "node:child_process";

const FORBIDDEN_PATH = [
  /(^|\/)release\//,
  /(^|\/)artifacts\//,
  /(^|\/)node_modules\//,
  /(^|\/)settings\.local\.json$/,
  /(^|\/)(\.DS_Store|.*\.orig|.*\.rej|.*\.patch|.*\.tmp)$/,
  /(^|\/)debug-[^/]*\.(ts|tsx|js|mjs)$/,
];
const ENV_FILE = /(^|\/)\.env(\.|$)/;
const SECRET_PATH = /(^|\/)(id_rsa|id_ed25519|.*\.pem)$/;

function stagedFiles() {
  try {
    return execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR"], {
      encoding: "utf8",
    })
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function stagedText(path) {
  try {
    return execFileSync("git", ["show", `:${path}`], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return "";
  }
}

function isEnvExample(path) {
  return /(^|\/)\.env\.example$/.test(path);
}

const failures = [];
for (const path of stagedFiles()) {
  if (FORBIDDEN_PATH.some((pattern) => pattern.test(path))) {
    failures.push(`${path}: 禁止提交发布产物、测试产物、临时文件或调试脚本`);
    continue;
  }
  if (ENV_FILE.test(path) && !isEnvExample(path)) {
    failures.push(`${path}: 禁止提交 .env（.env.example 除外）`);
    continue;
  }
  if (SECRET_PATH.test(path)) {
    failures.push(`${path}: 禁止提交密钥/私钥文件`);
    continue;
  }
  if (!/\.(ts|tsx|mjs|js)$/.test(path)) continue;
  // The checker names the patterns it forbids; scanning itself would always fail.
  if (path === "scripts/check-staged.mjs") continue;

  const lines = stagedText(path).split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    // Comments are prose; a type escape hatch in code is what the protocol forbids.
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    if (/\bas\s+any\b/.test(line) || /:\s*any\b/.test(line)) {
      failures.push(`${path}:${index + 1}: 禁止 any`);
    }
    if (/@ts-ignore|@ts-expect-error/.test(line)) {
      failures.push(`${path}:${index + 1}: 禁止无解释的 TypeScript 抑制`);
    }
  }
}

if (failures.length > 0) {
  console.error("提交被 staged 检查拦下：\n");
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error("\n修正后重新暂存；本检查只看 staged 内容，不修改文件。");
  process.exit(1);
}
