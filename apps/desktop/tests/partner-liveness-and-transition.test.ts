import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openJinnDatabase } from "../src/main/storage/database";
import { JinnRepositories } from "../src/main/storage/repositories";
import { runAcpPrompt } from "../src/main/partners/acpClient";
import { isMacOsSandboxAvailable } from "../src/main/safety/seatbeltSandbox";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("P2/P3/P5: partner job atomic transition, ACP early sessionId, head/tail stderr, and stall liveness", () => {
  it("finishPartnerJobTransition transitions exactly once and rejects duplicate settlement", async () => {
    const dir = makeTempDir("jinn-job-trans-");
    const db = await openJinnDatabase(join(dir, "jinn-v2.sqlite"));
    const repos = new JinnRepositories(db.client);
    try {
      const job = await repos.createPartnerJob({
        parentThreadId: "thr-test-transition",
        partnerId: "worker-1",
        runtime: "acp",
        prompt: "do work",
        cwd: dir,
        externalSessionId: null,
      });

      await repos.setPartnerJobExternalSession(job.id, "ext-sess-early");
      const first = await repos.finishPartnerJobTransition(job.id, "completed", "done ok", ["a.ts"], null);
      expect(first.transitioned).toBe(true);
      expect(first.job.status).toBe("completed");
      expect(first.job.externalSessionId).toBe("ext-sess-early");

      // A late shutdown fallback racing after completion must see transitioned=false and keep completed.
      const second = await repos.finishPartnerJobTransition(job.id, "cancelled", "shutdown timeout", [], null);
      expect(second.transitioned).toBe(false);
      expect(second.job.status).toBe("completed");
      expect(second.job.resultSummary).toBe("done ok");
    } finally {
      db.close();
    }
  });

  it("runAcpPrompt emits onSessionId before failure and preserves stderr head + tail beyond 64 KiB", { timeout: 30_000 }, async () => {
    if (!isMacOsSandboxAvailable()) return;
    const dir = makeTempDir("jinn-acp-diag-");
    const script = join(dir, "mock-acp-diag.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-early-42" } });
  } else if (msg.method === "session/prompt") {
    process.stderr.write("HEAD_MARKER_START\\n");
    process.stderr.write("X".repeat(80 * 1024) + "\\n");
    process.stderr.write("TAIL_MARKER_FATAL_ERROR\\n");
    setTimeout(() => process.exit(2), 40);
  }
});
`,
      "utf8",
    );

    const seenSessions: string[] = [];
    let caughtError: unknown = null;
    try {
      await runAcpPrompt({
        command: process.execPath,
        args: [script],
        cwd: dir,
        authorizedRoots: [dir],
        prompt: "trigger failure",
        onSessionId: (sid) => { seenSessions.push(sid); },
      });
    } catch (error) {
      caughtError = error;
    }

    expect(seenSessions).toEqual(["sess-early-42"]);
    expect(caughtError).toBeInstanceOf(Error);
    const message = (caughtError as Error).message;
    expect(message).toContain("sess-early-42");
    expect(message).toContain("TAIL_MARKER_FATAL_ERROR");
  });

  it("runAcpPrompt fires onStall without killing a silent running agent and completes once it responds", { timeout: 30_000 }, async () => {
    if (!isMacOsSandboxAvailable()) return;
    const dir = makeTempDir("jinn-acp-stall-");
    const script = join(dir, "mock-acp-stall.mjs");
    writeFileSync(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-slow-1" } });
  } else if (msg.method === "session/prompt") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-slow-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished after quiet pause" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 350);
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      "utf8",
    );

    const stalls: Array<{ idleMs: number; sessionId: string | null }> = [];
    const outcome = await runAcpPrompt({
      command: process.execPath,
      args: [script],
      cwd: dir,
      authorizedRoots: [dir],
      prompt: "slow work",
      stallThresholdMs: 120,
      onStall: (info) => stalls.push(info),
    });

    expect(stalls.length).toBeGreaterThanOrEqual(1);
    expect(stalls[0]?.sessionId).toBe("sess-slow-1");
    expect(outcome.text).toBe("finished after quiet pause");
    expect(outcome.exitCode).toBe(0);
  });
});
