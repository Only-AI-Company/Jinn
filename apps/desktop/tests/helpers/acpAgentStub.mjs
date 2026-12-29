import { Readable, Writable } from "node:stream";
import { agent, methods, ndJsonStream } from "@agentclientprotocol/sdk";

/**
 * An external agent for the tests, written with the official SDK's own agent side over stdio — so
 * what the client is tried against is the protocol as specified, not as an old client guessed it.
 *
 * It answers a prompt with "ACP_OK:<the prompt>". When the prompt is "ask:<label>" it first asks
 * the client for permission and answers "CHOSEN:<what the client chose>". When the prompt is
 * "askthen:<words>" it asks the same way and then answers with those words, whatever was chosen —
 * how an agent that carries on after it was refused behaves. "die:<why>" and "askdie:<what>" end
 * the process without an answer, the second after it asked — how an agent that crashes behaves.
 */
const app = agent({ name: "jinn-test-agent" })
  .onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }))
  .onRequest(methods.agent.session.new, () => ({ sessionId: "acp-sess-42" }))
  .onRequest(methods.agent.session.close, () => ({}))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt.map((block) => (block.type === "text" ? block.text : "")).join("");
    // Asked to hang, it takes the prompt and never answers: how a worker that runs past its time behaves.
    if (process.argv.includes("--hang")) return new Promise(() => {});
    if (text.startsWith("die:")) process.exit(3);
    let answer = `ACP_OK:${text}`;
    if (text.startsWith("ask:") || text.startsWith("askthen:") || text.startsWith("askdie:")) {
      const asked = text.slice(text.indexOf(":") + 1);
      const permission = await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "call-1", title: `Run ${asked}`, kind: "execute" },
        options: [
          { optionId: "opt-allow-always", kind: "allow_always", name: "Always allow" },
          { optionId: "opt-allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "opt-reject-once", kind: "reject_once", name: "Reject once" },
        ],
      });
      if (text.startsWith("askdie:")) process.exit(3);
      const chosen = permission.outcome.outcome === "selected" ? permission.outcome.optionId : permission.outcome.outcome;
      answer = text.startsWith("askthen:") ? asked : `CHOSEN:${chosen}`;
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
    });
    return { stopReason: "end_turn" };
  });

await app.connectWith(
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
  () => new Promise(() => {}),
);
