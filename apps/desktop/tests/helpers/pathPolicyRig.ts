import { setHostOwnBridge } from "../../src/main/pi/hostOwnBridge";
import { MemoryService } from "../../src/main/memory/memoryService";
import { TurnTrustRegistry } from "../../src/main/pi/turnTrust";
import { domainRig } from "./domainRig";
import { PersonaService } from "../../src/main/memory/personaService";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DualProfileBrowserManager } from "../../src/main/browser/browserManager";
import type { PartnerManager } from "../../src/main/partners/partnerManager";
import { ExtensionManager } from "../../src/main/pi/extensionManager";
import { registerJinnHostBridge } from "../../src/main/pi/hostBridge";
import { PiSessionHost } from "../../src/main/pi/sessionHost";
import { ProviderManager } from "../../src/main/providers/providerManager";
import { ApprovalService } from "../../src/main/safety/approvalService";
import { BlobStore } from "../../src/main/storage/blobStore";
import { ConfigStore } from "../../src/main/storage/configStore";
import { CredentialVault, type VaultKeyProtector } from "../../src/main/storage/credentialVault";
import { openJinnDatabase } from "../../src/main/storage/database";
import { resolveJinnPaths } from "../../src/main/storage/paths";
import { JinnRepositories } from "../../src/main/storage/repositories";
import { createCredentialVaultCipher, KeychainVault } from "../../src/main/storage/vault";
import { VaultCredentialStore } from "../../src/main/storage/vaultCredentialStore";
import { setJinnHostBridge } from "../../src/shared/hostBridge";

/**
 * A real Pi session on the real stack (temp profile, real extensions, real Seatbelt), driven by a
 * stand-in model that calls exactly the tools a test names, and records what each was told.
 */

const memoryProtector: VaultKeyProtector = {
  async wrap(dek) {
    return Buffer.from(dek);
  },
  async unwrap(wrapped) {
    return Buffer.from(wrapped);
  },
};

export const execFileAsync = promisify(execFile);
const cleanupDirs: string[] = [];

export function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

export interface ScriptedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/**
 * Minimal OpenAI Chat Completions mock server that scripts a sequence of tool calls
 * and captures every tool_result message returned by the real Pi 1.8.0 AgentSession.
 */
async function startScriptedToolServer(calls: readonly ScriptedToolCall[]): Promise<{
  readonly baseUrl: string;
  readonly toolResults: Array<{ readonly toolCallId: string; readonly content: string }>;
  close(): Promise<void>;
}> {
  let step = 0;
  const toolResults: Array<{ readonly toolCallId: string; readonly content: string }> = [];

  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as {
        messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
      };
      const msgs = parsed.messages ?? [];
      for (const m of msgs) {
        if (m.role === "tool" && typeof m.tool_call_id === "string") {
          const text =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content
                    .map((p: { text?: string }) => (typeof p.text === "string" ? p.text : ""))
                    .join("\n")
                : String(m.content ?? "");
          if (!toolResults.some((r) => r.toolCallId === m.tool_call_id)) {
            toolResults.push({ toolCallId: m.tool_call_id, content: text });
          }
        }
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      const current = calls[step];
      step += 1;
      if (current) {
        const callId = `call_${step}`;
        const chunk1 = {
          id: `chatcmpl-${step}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "mock-model",
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: callId,
                    type: "function",
                    function: { name: current.name, arguments: JSON.stringify(current.args) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
        const chunk2 = {
          id: `chatcmpl-${step}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "mock-model",
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const finalChunk1 = {
        id: `chatcmpl-final`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-model",
        choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
      };
      const finalChunk2 = {
        id: `chatcmpl-final`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: "mock-model",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      };
      res.write(`data: ${JSON.stringify(finalChunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(finalChunk2)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    toolResults,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

export async function runRealPiTurn(workspace: string, calls: readonly ScriptedToolCall[]): Promise<{
  readonly toolResults: ReadonlyArray<{ readonly toolCallId: string; readonly content: string }>;
  readonly seenInputPaths: ReadonlyArray<{ readonly toolCallId: string; readonly path: unknown }>;
}> {
  const tempRoot = createTempDir("jinn-pi-path-harness-");
  const userData = createTempDir("jinn-pi-path-ud-");
  const server = await startScriptedToolServer(calls);
  const db = await openJinnDatabase(":memory:");
  const seenInputPaths: Array<{ readonly toolCallId: string; readonly path: unknown }> = [];

  try {
    const paths = resolveJinnPaths({ homeDir: tempRoot, userDataDir: userData });
    const configStore = new ConfigStore(paths);
    const extManager = new ExtensionManager(paths, configStore);
    configStore.ensureInitialized(extManager.getBuiltinPackagePaths());

    const credentialVault = new CredentialVault(userData, memoryProtector);
    await credentialVault.initialize({ createIfMissing: true });
    const providerCreds = new VaultCredentialStore(userData, credentialVault);
    const providerManager = new ProviderManager(userData, credentialVault, providerCreds);
    await providerManager.createCustomProvider({
      id: "mock-local",
      name: "Mock Local",
      api: "openai-completions",
      baseUrl: server.baseUrl,
      authMode: "none",
    });
    await providerManager.addModel("mock-local", { id: "mock-model", name: "Mock Model" });

    const repos = new JinnRepositories(db.client);
    const vault = new KeychainVault(paths.secretsFile, createCredentialVaultCipher(credentialVault), providerCreds);
    extManager.setVault(vault);
    const blobStore = new BlobStore(paths.blobsDir);
    const approvalService = new ApprovalService(repos);

    const browserStub = {
      listProfiles: () => [],
      open: async () => {
        throw new Error("unused");
      },
      inspect: async () => {
        throw new Error("unused");
      },
      act: async () => ({ ok: true, message: "ok", url: "" }),
      tab: async () => "ok",
      dialog: async () => "ok",
      requestHandoff: async () => ({ resumed: true, url: "" }),
      inspectRisk: async () => null,
      // Told by the host as each run ends; nothing is open in this rig, so there is nothing to close.
      endAgentRun: async () => undefined,
    } as unknown as DualProfileBrowserManager;

    const partnerStub = {
      listPartners: () => configStore.listPartners(),
      delegate: async () => {
        throw new Error("unused");
      },
      getJobStatus: async () => null,
      cancelJob: async () => false,
      upsertPartner: (c: Parameters<PartnerManager["upsertPartner"]>[0]) => c,
    } as unknown as PartnerManager;

    const sessionHost = new PiSessionHost(paths, configStore, repos, providerManager, extManager);
    const bridge = registerJinnHostBridge({
      configStore,
      repos,
      vault,
      blobStore,
      approvalService,
      browserManager: { ...browserStub, alwaysAskMatches: async () => false } as unknown as DualProfileBrowserManager,
      partnerManager: partnerStub,
      sessionHost,
      extensionManager: extManager,
      memoryService: new MemoryService(paths, new TurnTrustRegistry()),
      turnTrust: new TurnTrustRegistry(),
      personaService: new PersonaService(configStore, new TurnTrustRegistry()),
      selfUpdates: { post: () => undefined },
      ...domainRig(repos, extManager),
    });

    try {
      const thread = await sessionHost.createThread({
        title: "Path Policy Real Session",
        workspacePath: workspace,
      });

      const origEval = bridge.safety.evaluateToolCall.bind(bridge.safety);
      (
        bridge.safety as {
          evaluateToolCall: typeof bridge.safety.evaluateToolCall;
        }
      ).evaluateToolCall = async (req) => {
        const res = await origEval(req);
        seenInputPaths.push({
          toolCallId: req.toolCallId,
          path: res.rewrittenPath ?? req.input.path,
        });
        return res;
      };

      await sessionHost.sendMessage({
        threadId: thread.id,
        text: "Run path policy probe",
        model: { provider: "mock-local", modelId: "mock-model" },
      });

      return { toolResults: server.toolResults, seenInputPaths };
    } finally {
      await sessionHost.dispose();
      setJinnHostBridge(null);
      setHostOwnBridge(null);
    }
  } finally {
    db.close();
    await server.close();
  }
}

/** Removes every temporary directory a test of the path policy made. */
export function cleanupPathPolicyDirs(): void {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
