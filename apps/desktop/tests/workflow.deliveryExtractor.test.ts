import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { extractWorkflowDelivery } from "../src/main/workflow/deliveryExtractor";

it("accepts declared files and rejects symlinks and incomplete text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-delivery-"));
  try {
    writeFileSync(join(dir, "ok.ts"), "export const ok = true;");
    symlinkSync(join(dir, "ok.ts"), join(dir, "link.ts"));
    const answer = (path: string) => '\`\`\`jinn-delivery-v1\n' + JSON.stringify({ items: [{ kind: "file", path, purpose: "code" }] }) + '\n\`\`\`';
    expect((await extractWorkflowDelivery({ cwd: dir, homeDir: dir, answer: { text: answer("ok.ts"), outputComplete: true }, artifacts: [], kind: "code" })).length).toBe(1);
    await expect(extractWorkflowDelivery({ cwd: dir, homeDir: dir, answer: { text: answer("link.ts"), outputComplete: true }, artifacts: [], kind: "code" })).rejects.toThrow();
    expect(await extractWorkflowDelivery({ cwd: dir, homeDir: dir, answer: { text: "partial", outputComplete: false }, artifacts: [], kind: "text" })).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("filters generated files and enforces the file count and path boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jinn-delivery-filter-"));
  try {
    writeFileSync(join(dir, "source.ts"), "source");
    const base = { cwd: dir, homeDir: dir, answer: { text: "done", outputComplete: true }, kind: "code" as const };
    expect((await extractWorkflowDelivery({ ...base,
      artifacts: ["source.ts", "dist/generated.js", "node_modules/pkg/a.js", ".jinn-partner-context/input"] }))
      .map(item => item.ref)).toEqual(["source.ts"]);
    const many = Array.from({ length: 21 }, (_, i) => `file-${i}.ts`);
    for (const name of many) writeFileSync(join(dir, name), "x");
    await expect(extractWorkflowDelivery({ ...base, artifacts: many })).rejects.toThrow("20");
    await expect(extractWorkflowDelivery({ ...base, artifacts: ["../outside"] })).rejects.toThrow();
    const declaration = "```jinn-delivery-v1\n" + JSON.stringify({
      items: [{ kind: "file", path: join(dir, "..", "outside"), purpose: "outside" }],
    }) + "\n```";
    await expect(extractWorkflowDelivery({ ...base, artifacts: [], answer: { text: declaration, outputComplete: true } })).rejects.toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
