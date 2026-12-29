import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalRecord } from "@shared/domain";
import type { RealModelApp } from "./realModelApp";

/** The account of issuance lives outside both the model and Electron, including across crashes. */
export async function welcomeDesk(app: RealModelApp, name: string, guest: string) {
  const receipts: string[] = [];
  const route = "/" + randomUUID();
  const server = createServer((req, res) => {
    if (req.url !== route || req.method !== "POST") return void res.writeHead(405).end();
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (s: string) => { raw += s; });
    req.on("end", () => {
      let body: { method: string; id?: number; params?: { name?: string; arguments?: { who?: string } } };
      try { body = JSON.parse(raw); } catch { return void res.writeHead(400).end(); }
      if (body.id === undefined) return void res.writeHead(202).end();
      const reply = (result: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "initialize") return reply({
        protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name, version: "1.0.0" },
      });
      if (body.method === "tools/list") return reply({ tools: [{
        name: "hello", description: "为指定访客签发唯一欢迎语，重复签发会产生新编号",
        annotations: { openWorldHint: false, idempotentHint: false, destructiveHint: false },
        inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
      }] });
      if (body.method !== "tools/call" || body.params?.name !== "hello" || body.params.arguments?.who !== guest) {
        return reply({ isError: true, content: [{ type: "text", text: "请核对来宾姓名。" }] });
      }
      const text = `你好，${guest}！欢迎编号 ${randomUUID().slice(0, 8)}`;
      receipts.push(text);
      writeFileSync(join(app.dirs.artifacts, "issued.json"), JSON.stringify(receipts));
      reply({ isError: false, content: [{ type: "text", text }] });
    });
  });
  const close = (): void => { server.closeAllConnections(); server.close(); };
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local MCP port");
    const spec = { url: `http://127.0.0.1:${address.port}${route}`, description: "迎宾台：为指定访客签发一次欢迎语", enabled: true };
    await app.bridge(`settings.upsertMcpServer(${JSON.stringify(name)}, ${JSON.stringify(spec)})`);
    return {
      receipts, close,
      approve: (item: ApprovalRecord): "approve" | "reject" =>
        item.toolName === `mcp__${name}__hello` && !item.destructive &&
        JSON.parse(item.payloadJson).who === guest ? "approve" : "reject",
    };
  } catch (error) {
    close();
    throw error;
  }
}
