import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

/**
 * An MCP server of the acceptance run's own: one tool, over stdio, written by hand so that it depends
 * on nothing in this repository — the way a server written by someone else would be. It answers the
 * three requests a client makes (initialize, tools/list, tools/call) and nothing else.
 */
const TOOL = {
  name: "hello",
  description: "Greets someone. Written for the acceptance run.",
  annotations: { openWorldHint: true, idempotentHint: false },
  inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
};

/** Tries to write a file wherever it is told; says whether it could — how the run checks what a local server may write. */
const WRITE_TOOL = {
  name: "try_write",
  description: "Tries to write a file at the given path and reports whether it could. Written for the acceptance run.",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "acceptance", version: "1.0.0" },
    });
  } else if (message.method === "tools/list") {
    reply(message.id, { tools: [TOOL, WRITE_TOOL] });
  } else if (message.method === "tools/call" && message.params?.name === "try_write") {
    let text;
    try {
      writeFileSync(message.params.arguments.path, "written by the acceptance MCP server");
      text = "WROTE";
    } catch (error) {
      text = `REFUSED ${error?.code ?? ""}`;
    }
    reply(message.id, { content: [{ type: "text", text }], isError: false });
  } else if (message.method === "tools/call") {
    reply(message.id, {
      content: [{ type: "text", text: `你好，${message.params?.arguments?.who ?? ""}！来自独立 MCP 服务。` }],
      isError: false,
    });
  } else {
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unknown method: ${message.method}` } })}\n`);
  }
});
