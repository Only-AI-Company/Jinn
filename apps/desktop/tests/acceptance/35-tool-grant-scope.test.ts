import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { ApprovedToolGrant } from "@shared/domain";
import { addCustomProviderThroughSettings, currentThread, send } from "./harness/flows";
import { finish, launchApp, type LaunchedApp } from "./harness/launchApp";
import type { ScriptedReply } from "./harness/scriptedModel";

/**
 * Closes the P0-2 review gap: a host tool grant must not survive its source being replaced under
 * the same name. The grant carries a server signature (a hash of the executable definition), so
 * re-pointing `grant-x` to a different server must make the model ask again — while a grant on an
 * untouched source (`grant-y`) keeps answering without asking. Every approval is resolved through
 * the approvals bridge the way the product's own card would.
 */

const call = (id: string, name: string, args: Record<string, unknown>): ScriptedReply => ({ toolCalls: [[id, name, args]] });

describe("P0-2 待补：同名换源后旧授权不转移", () => {
  let app: LaunchedApp;
  let copy: string;
  let approvalsSeen = 0;

  /** Calls an MCP tool; answers any approval for it; reports whether the person was asked at all. */
  async function callTool(label: string, toolName: string, alwaysAllow: boolean): Promise<boolean> {
    const before = await app.bridge<{ readonly id: string }[]>("approvals.listPending()");
    app.model.enqueue(call(`t-${label}`, toolName, { who: "审计" }), { text: "好的。" });
    await send(app.window, `审计 ${label}：调用 ${toolName}。`);
    let asked = false;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const pending = await app.bridge<{ readonly id: string; readonly toolName: string }[]>("approvals.listPending()");
      const mine = pending.find((item) => item.toolName === toolName && !before.some((old) => old.id === item.id));
      if (mine) {
        asked = true;
        approvalsSeen += 1;
        await app.bridge(`approvals.resolve(${JSON.stringify(mine.id)}, "approved", "授权审计", ${alwaysAllow ? "true" : "undefined"})`);
        continue;
      }
      const gone = app.window;
      const settled = await gone.exists({ name: "好的。" }).catch(() => false);
      if (settled && pending.length === 0) break;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await app.window.waitUntilGone({ name: "停止执行" }, 40_000);
    return asked;
  }

  beforeAll(async () => {
    app = await launchApp({ env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
    await addCustomProviderThroughSettings(app.window, app.model.url ?? "");
    app.model.clear();
    void (await currentThread(app.bridge));
    const mcpServer = join(import.meta.dirname, "harness", "standaloneMcp.mjs");
    copy = join(mkdtempSync(join(tmpdir(), "p02-grant-copy-")), "standaloneMcp-copy.mjs");
    copyFileSync(mcpServer, copy);
    for (const id of ["grant-x", "grant-y"]) {
      await app.bridge(
        `settings.upsertMcpServer(${JSON.stringify(id)}, { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(mcpServer)}], exposure: "direct", enabled: true })`,
      );
    }
  }, 120_000);

  afterAll(async () => {
    await finish(app);
  });

  test("对两个来源分别授一次常驻授权，授权按来源签收", async () => {
    expect(await callTool("x1", "mcp__grant_x__hello", true)).toBe(true);
    expect(await callTool("y1", "mcp__grant_y__hello", true)).toBe(true);
    const grants = await app.bridge<readonly ApprovedToolGrant[]>("approvals.listToolGrants()");
    expect(grants.map((grant) => grant.toolName).sort()).toEqual(["mcp__grant_x__hello", "mcp__grant_y__hello"]);
    // The grant names its own source, and each carries a signature of the executable definition —
    // identical definitions legitimately share one; the serverName gate keeps them apart.
    expect(grants.find((grant) => grant.toolName === "mcp__grant_x__hello")?.serverName).toBe("grant-x");
    expect(grants.find((grant) => grant.toolName === "mcp__grant_y__hello")?.serverName).toBe("grant-y");
    expect(grants.every((grant) => grant.serverSignature.length > 0)).toBe(true);
  });

  test("同名换源：旧授权不转移，模型必须重新问人", async () => {
    await app.bridge(
      `settings.upsertMcpServer('grant-x', { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(copy)}], exposure: "direct", enabled: true })`,
    );
    const askedAgain = await callTool("x2", "mcp__grant_x__hello", false);
    expect(askedAgain, "the old grant answered for a replaced source — authorization transferred").toBe(true);
    // The stale grant itself stays on record untouched: it matches the definition it was given for,
    // not the one now living under the same name.
    const grants = await app.bridge<readonly ApprovedToolGrant[]>("approvals.listToolGrants()");
    expect(grants.filter((grant) => grant.toolName === "mcp__grant_x__hello")).toHaveLength(1);
  });

  test("未动的来源：授权仍然直接生效，不再问人", async () => {
    const asked = await callTool("y2", "mcp__grant_y__hello", false);
    expect(asked, "an untouched source's grant stopped working").toBe(false);
  });
});
