import { afterEach, beforeEach, expect, it } from "vitest";
import { checkScriptFailures, ScriptedModel } from "./acceptance/harness/scriptedModel";

let model: ScriptedModel;
beforeEach(() => { model = new ScriptedModel(); });
afterEach(async () => { await model.close(); checkScriptFailures(); });

async function request(names: string[]): Promise<Response> {
  return fetch(model.url ?? await model.listen(), {
    method: "POST",
    body: JSON.stringify({ tools: names.map(name => ({ function: { name } })) }),
    signal: AbortSignal.timeout(2000),
  });
}

it("reports a failed script, ends HTTP and discards its remaining responses", async () => {
  model.enqueue(() => { throw new Error("missing page reference"); }, { text: "stale" });
  expect((await request([])).status).toBe(400);
  expect(() => model.check()).toThrow("missing page reference");
  expect((await request([])).status).toBe(400);
  expect(checkScriptFailures).toThrow("missing page reference");
  expect(await (await request([])).text()).not.toContain("stale");
});

it("requires the discovered browser schema before issuing the intended call", async () => {
  const name = "mcp__browser__browser_snapshot";
  model.enqueue({ toolCalls: [["snap", name, {}]] });
  expect(await (await request(["tool_search"])).text()).toContain("tool_search");
  expect((await request(["tool_search"])).status).toBe(400);
  expect(checkScriptFailures).toThrow(name);
  model.enqueue({ toolCalls: [["snap", name, {}]] });
  expect(await (await request(["tool_search"])).text()).toContain("tool_search");
  expect(await (await request(["tool_search", name])).text()).toContain(name);
});
