import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sseFinish, sseStart, sseText, sseToolCalls } from "./helpers/fakeModel";
import { bootLiveHost, type LiveHostRig } from "./helpers/liveHost";
import { expectNoSyntheticSecret, SYNTHETIC_LINES } from "./helpers/redactionSamples";

/**
 * The same synthetic secrets sent out by the ways a real turn has: what the model is sent, the
 * conversation's file, output too large to send (saved whole elsewhere), and the rest of the app's
 * home. The lines are produced by the tool from encoded text, so that the command the model wrote —
 * kept in the conversation's file as it was written — does not spell them either: what is looked for
 * is what came *out* of a tool, which until 2026-12-14 reached each of these ways as it was.
 */

let rig: LiveHostRig | null = null;
const dirs: string[] = [];

afterEach(async () => {
  if (rig) {
    await rig.close();
    rig = null;
  }
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Every file under a directory, as text. */
function textsUnder(dir: string): string[] {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name as string))
    .filter((file) => statSync(file).isFile())
    .map((file) => readFileSync(file, "utf8"));
}

describe("synthetic secrets in what a tool returns", () => {
  it("reach none of the ways out: the model's requests, the conversation's file, the saved large output, the app's home", async () => {
    rig = await bootLiveHost();
    const workspace = mkdtempSync(join(tmpdir(), "jinn-redaction-ws-"));
    dirs.push(workspace);
    const encoded = SYNTHETIC_LINES.map((line) => `'${Buffer.from(line).toString("base64")}'`).join(" ");
    const say = (which: number): string => `printf '%s' ${encoded.split(" ")[which]} | base64 -d; printf '\\n';`;
    // Over the budget of one return (24 KB), with a secret before the bulk and one after it.
    const command = [
      "for b in " + encoded + "; do printf '%s' \"$b\" | base64 -d; printf '\\n'; done;",
      "printf 'x%.0s' {1..30000}; printf '\\nstatus: token: expired\\n';",
      say(0),
    ].join(" ");
    rig.onRespond(({ res, index }) => {
      sseStart(res);
      if (index === 1) {
        sseToolCalls(res, [["call-read", "bash", { command }]]);
        sseFinish(res, "tool_calls");
        return;
      }
      sseText(res, "看完了。");
      sseFinish(res, "stop");
    });
    const thread = await rig.sessionHost.createThread({ title: "读一份带密码的输出", workspacePath: workspace });
    const accepted = await rig.sessionHost.acceptMessage({ threadId: thread.id, text: "看看这个文件", model: rig.model });
    if (accepted.kind !== "started") throw new Error("the turn did not start");
    expect((await accepted.outcome).status).toBe("completed");

    // What the model was sent: every request body, in order.
    expect(rig.requests.length).toBeGreaterThan(1);
    rig.requests.forEach((body, at) => expectNoSyntheticSecret(JSON.stringify(body), `the model's request ${at + 1}`));
    // The return did reach the model, as the note about saved output says, and the tool really printed the lines.
    const last = JSON.stringify(rig.requests.at(-1));
    expect(last).toContain("token: expired");
    expect(last).toMatch(/\[REDACTED:[A-Z_]+_[a-z2-7]{8}\]/);

    // The conversation's file, the saved large output, and everything else the app wrote.
    const home = textsUnder(rig.paths.homeDir);
    expect(home.length).toBeGreaterThan(0);
    const spilled = textsUnder(rig.paths.blobsDir);
    expect(spilled.length).toBeGreaterThan(0);
    const saved = spilled.join("\n");
    // Each of the three lines as it was masked, and the first again after the bulk.
    expect(saved.match(/password=\[REDACTED:VALUE_[a-z2-7]{8}\]/g)?.length ?? 0).toBe(3);
    expect(saved.match(/\{"password":"\[REDACTED:VALUE_[a-z2-7]{8}\]"}/g)?.length ?? 0).toBe(1);
    expect(saved).toContain("token: expired");
    expect(saved).toContain("x".repeat(30000));
    home.forEach((text, at) => expectNoSyntheticSecret(text, `a file under the app's home (${at + 1})`));
  }, 30_000);
});
