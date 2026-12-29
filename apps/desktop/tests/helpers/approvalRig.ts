import { join } from "node:path";
import { ApprovalService } from "../../src/main/safety/approvalService";
import { evaluateSafetyToolCall, type InflightApprovedCall } from "../../src/main/safety/toolEvaluator";
import { ConfigStore } from "../../src/main/storage/configStore";
import { openJinnDatabase } from "../../src/main/storage/database";
import { resolveJinnPaths } from "../../src/main/storage/paths";
import { JinnRepositories } from "../../src/main/storage/repositories";
import { makeTempDir } from "./vaultTestKit";

/** What the evaluator of a rig reads and writes besides the call itself. */
export interface EvaluatorDeps {
  readonly configStore: ConfigStore;
  readonly repos: JinnRepositories;
  readonly approvalService: ApprovalService;
  readonly inflightByCallId: Map<string, InflightApprovedCall>;
}

/** A real approval service, repositories and evaluator on temporary directories: nothing here is a stand-in. */

export async function makeApprovalRig() {
  const dir = makeTempDir("jinn-idem-");
  const paths = resolveJinnPaths({ homeDir: join(dir, "home"), userDataDir: join(dir, "data") });
  const configStore = new ConfigStore(paths);
  configStore.ensureInitialized();
  const db = await openJinnDatabase(":memory:");
  const repos = new JinnRepositories(db.client);
  const approvalService = new ApprovalService(repos);
  const deps: EvaluatorDeps = { configStore, repos, approvalService, inflightByCallId: new Map<string, InflightApprovedCall>() };
  const evaluate = (
    sessionId: string,
    toolCallId: string,
    toolName: string,
    input: Record<string, unknown>,
    annotations?: { destructiveHint?: boolean },
    runKey = "run-0",
  ) =>
    evaluateSafetyToolCall(
      {
        configStore: deps.configStore,
        repos,
        approvalService,
        resolveThreadId: (id) => id,
        getAuthorizedWorkspaces: async () => [dir],
        riskClassifiersFor: () => new Map(),
        resolvePartnerId: () => undefined,
        inflightByCallId: deps.inflightByCallId,
      },
      { sessionId, runKey, toolCallId, toolName, input, cwd: dir, annotations },
    );
  return {
    deps,
    repos,
    approvalService,
    dir,
    paths,
    evaluate,
    /** The duplicate lock a call still holds, found by its call id whatever its session. */
    fingerprintOf: (toolCallId: string): string => {
      for (const [key, call] of deps.inflightByCallId) if (key.endsWith(`\u0000${toolCallId}`)) return call.fingerprint;
      throw new Error(`no in-flight call ${toolCallId}`);
    },
    close: () => db.close(),
  };
}