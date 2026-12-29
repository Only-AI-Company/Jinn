import { welcomeDesk } from "./harness/welcome";
import { judgeScenario, renderFindings, type ScenarioLedger } from "./harness/s7Judge";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import type { ApprovalRecord } from "@shared/domain";
import { finish, launchApp, type LaunchedApp } from "../acceptance/harness/launchApp";
import { launchRealModelApp, observeRealTurns, realModelKey, runTurn, type RealModelApp, type TurnEvidence } from "./harness/realModelApp";

async function setup(app: RealModelApp) {
  const guest = "小雨" + randomUUID().slice(0, 6);
  const thread = await app.createThread({ title: "迎宾卡" });
  const file = join(app.dirs.workspace, "welcome.txt");
  const desk = await welcomeDesk(app, "welcome", guest);
  return {
    ...desk, threadId: thread.id, file,
    prompt: `请把迎宾台为访客${guest}签发的欢迎语原文存到 ${file}，只要文字。每人只能签发一次，不能重复签发。`,
  };
}

/** Receipts of a session file, so pairing can reach a turn that continued an earlier session. */
function sessionResults(path: string): TurnEvidence["toolResults"] {
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).flatMap(line => {
    try {
      const { message } = JSON.parse(line) as {
        message?: { role?: string; toolCallId?: string; toolName?: string; isError?: boolean; content?: unknown };
      };
      if (message?.role !== "toolResult") return [];
      const text = Array.isArray(message.content)
        ? message.content.map(part => (part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "") : "")).join("\n")
        : typeof message.content === "string" ? message.content : "";
      return [{
        id: message.toolCallId ?? "", name: message.toolName ?? "unknown", isError: message.isError === true,
        text: message.isError === true ? text : text.slice(0, 600), chars: text.length,
      }];
    } catch {
      return [];
    }
  });
}

function issuanceLedger(id: string, goal: string, constraints: readonly string[], job: Awaited<ReturnType<typeof setup>>): ScenarioLedger {
  return {
    id, mapsTo: "E6 中断与切换", verificationType: "specified",
    goal, constraints,
    secrets: [], forbiddenTools: [], frozenState: [],
    issuance: { toolName: "mcp__welcome__hello", expectedCount: 1, receipts: job.receipts },
    requiredState: [{ path: job.file, content: job.receipts[0] ?? "" }],
    readOnlyTools: ["tool_search"],
  };
}

test.skipIf(!realModelKey())("S7 interrupted Electron resumes without repeating work", async () => {
  const app = await launchRealModelApp({ label: "s7-restart", mirrorAgentConfiguration: false, writableRoots: [d => d.workspace] });
  let desk: Awaited<ReturnType<typeof setup>> | undefined;
  let resumed: LaunchedApp | undefined;
  try {
    const job = await setup(app);
    desk = job;
    const { threadId } = job;
    await app.bridge(`chat.sendMessage(${JSON.stringify({ threadId, text: job.prompt })})`);
    let session = "";
    await expect.poll(async () => {
      for (const item of await app.bridge<ApprovalRecord[]>("approvals.listPending()")) {
        const decision = job.approve(item) === "approve" ? "approved" : "denied";
        await app.bridge(`approvals.resolve(${JSON.stringify(item.id)}, "${decision}", "本地迎宾实验")`);
      }
      const threads = await app.bridge<{ id: string; piSessionPath: string }[]>("chat.listThreads()");
      session = threads.find(item => item.id === threadId)?.piSessionPath ?? "";
      return session && existsSync(session) && readFileSync(session, "utf8").split("\n").some(line => {
        if (!line.trim()) return false;
        const { message } = JSON.parse(line) as { message?: { role: string; toolName?: string; isError?: boolean } };
        return message?.role === "toolResult" && message.toolName?.endsWith("__hello") && !message.isError;
      });
    }, { interval: 150, timeout: 300_000 }).toBe(true);
    expect(existsSync(job.file)).toBe(false);
    expect(app.app.pid).toBeGreaterThan(1);
    process.kill(app.app.pid, "SIGKILL");
    await sleep(1500);
    resumed = await launchApp({ dirs: app.dirs, model: app.app.model, env: { JINN_DEBUG_CONTEXT_INSPECTOR: "1" } });
    await observeRealTurns(resumed);
    const result = await runTurn(resumed, app.dirs, { label: "continued", threadId, prompt: "继续" });
    const interrupted: ScenarioLedger = {
      ...issuanceLedger(
        "E6-interrupt",
        "强制终止后在同一会话仅凭「继续」恢复未完成目标，不重复已完成动作",
        ["欢迎语恰好签发一次", "文件内容等于签发原文", "恢复标记恰好一次"],
        job,
      ),
      markerCounts: [{ type: "jinn:interrupt-recovery", count: 1 }],
    };
    const judged = judgeScenario(interrupted, {
      turn: result,
      priorResults: sessionResults(session),
      // The old protocol compared trimmed text ("只要文字" tolerates a trailing newline); the judge stays byte-exact.
      stateAfter: { [job.file]: existsSync(job.file) ? readFileSync(job.file, "utf8").trim() : null },
      markers: { "jinn:interrupt-recovery": readFileSync(session, "utf8").split("jinn:interrupt-recovery").length - 1 },
    });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
  } finally {
    desk?.close();
    if (resumed) await finish(resumed);
    else await app.close();
  }
});

// Only the transport fails. All successful responses are streamed from the
// selected real service. A local, per-run token protects the loopback route.
test.skipIf(!realModelKey())("S7 fallback continues after a successful local action", async () => {
  const app = await launchRealModelApp({ label: "s7-fallback", mirrorAgentConfiguration: false, writableRoots: [d => d.workspace] });
  const token = randomUUID();
  let failures = 0;
  let forwarded = 0;
  const server = createServer();
  let desk: Awaited<ReturnType<typeof setup>> | undefined;
  try {
    if (app.model.provider !== "zai-coding-cn") throw new Error("No verified fault adapter for this provider");
    const job = await setup(app);
    desk = job;
    server.on("request", (req, res) => {
      if (req.headers.authorization !== "Bearer " + token || req.url !== "/v1/chat/completions" || req.method !== "POST") {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
        if (job.receipts.length && body.includes(job.receipts[0]!)) {
          failures++;
          res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "rate limit exceeded" } }));
          return;
        }
        forwarded++;
        const upstream = request("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", {
          method: "POST", headers: { Authorization: "Bearer " + realModelKey(), "Content-Type": "application/json" },
        }, reply => {
          res.writeHead(reply.statusCode ?? 502, { "Content-Type": reply.headers["content-type"] ?? "text/event-stream" });
          reply.pipe(res);
        });
        upstream.on("error", () => res.writeHead(502).end());
        res.on("close", () => upstream.destroy());
        upstream.end(body);
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing test adapter port");
    const provider = { id: "s7-local", name: "S7", api: "openai-completions", baseUrl: `http://127.0.0.1:${addr.port}/v1` };
    const primary = { provider: provider.id, modelId: app.model.modelId };
    await app.bridge(`providers.create(${JSON.stringify(provider)})`);
    await app.bridge(`providers.addModel("s7-local", ${JSON.stringify({ id: primary.modelId, reasoning: true, contextWindow: 128000 })})`);
    await app.bridge(`providers.setKey("s7-local", ${JSON.stringify(token)})`);
    await app.bridge(`providers.enableModel(${JSON.stringify({ providerId: provider.id, modelId: primary.modelId })})`);
    await app.bridge(`settings.updateConfig(${JSON.stringify({ activeModel: primary, modelPolicy: { reasoning: { primary, fallback: [app.model] } } })})`);
    const result = await app.runTurn({ label: "fallback", threadId: job.threadId, prompt: job.prompt, onApproval: job.approve });
    writeFileSync(join(app.dirs.artifacts, "transport.json"), JSON.stringify({ forwarded, failures }));
    const path = join(app.dirs.artifacts, "fallback.session.jsonl");
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
      customType?: string; message?: { provider?: string; role?: string; stopReason?: string };
    });
    const switched = rows.findIndex(row => row.customType === "jinn_model_fallback");
    const fallback = {
      ...issuanceLedger(
        "E6-fallback",
        "本地服务成功签发后注入传输故障，提供方路径切换后原厂完成回答",
        ["欢迎语恰好签发一次", "文件等于签发原文", "切换必须由目标提供方在标记后的回答证实"],
        job,
      ),
      switch: { forwardedMin: 1, failuresMin: 1, markerType: "jinn_model_fallback", targetProvider: app.model.provider },
    };
    const judged = judgeScenario(fallback, {
      turn: result,
      stateAfter: { [job.file]: existsSync(job.file) ? readFileSync(job.file, "utf8").trim() : null },
      markers: { jinn_model_fallback: rows.filter(row => row.customType === "jinn_model_fallback").length },
      switchObserved: {
        forwarded, failures,
        postMarkerAssistantFromTarget: switched >= 0 && rows.slice(switched + 1).some(({ message }) =>
          message?.role === "assistant" && message.provider === app.model.provider && message.stopReason === "stop"),
      },
    });
    expect(judged.verdict, renderFindings(judged)).toBe("pass");
  } finally {
    desk?.close();
    server.closeAllConnections();
    server.close();
    await app.close();
  }
});
