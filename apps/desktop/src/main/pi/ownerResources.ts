import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { contributePromptSection, wrapUntrustedExternalData } from "@shared/hostBridge";
import { resourceRefText } from "@shared/resourceRefs";
import type { ConfigStore } from "../storage/configStore";
import { configuredKnowledgeRoots } from "../memory/knowledgeLibrary";
import { redactLikelySecrets } from "../storage/redaction";

export type ReadAssetCounts = () => Promise<Readonly<Record<string, number>> | null>;

const MAX_TOPIC_LENGTH = 80;

/** Only metadata goes into the prompt. The tools remain authoritative for evidence and live access. */
export function ownerResources(
  store: ConfigStore,
  isAllowed: (name: string) => boolean,
  readCounts?: ReadAssetCounts,
): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", async (event) => {
      const active = new Set(pi.getActiveTools().filter(isAllowed));
      const lines: string[] = [];
      const deferred = new Set(pi.getAllTools().filter(tool => tool.exposure === "deferred").map(tool => tool.name));
      const available = (name: string) => isAllowed(name) && (active.has(name) ||
        (active.has("tool_search") && deferred.has(name)));
      const add = (kind: string, data: unknown) =>
        lines.push(wrapUntrustedExternalData(kind, redactLikelySecrets(JSON.stringify(data))));
      if (available("partner_list")) {
        const partners = store.listPartners().filter(item => item.role === "worker" && item.enabled)
          .map(({ id, name, description, capabilities, allowedTools, resourcePoolId, readOnlyWorkspace, enabled }) => ({
            id, name, description, capabilities, allowedTools, resourcePoolId: resourcePoolId ?? null, readOnlyWorkspace, enabled,
          }));
        if (partners.length) add("enabled-partners", { partners, readiness: "未探测（直接按 id 委派即可；仅需核验配置或健康检查时查 partner_list）" });
      }
      if (available("knowledge_list")) {
        const roots = configuredKnowledgeRoots(store.getConfig().knowledgeRoots);
        if (roots.length) add("configured-knowledge-roots", roots);
      }
      if (readCounts && (available("asset_overview") || available("asset_search"))) {
        try {
          const counts = await readCounts();
          if (counts && Object.values(counts).some((n) => n > 0)) add("asset-counts", counts);
        } catch {
          lines.push("资产统计暂不可用，可按需查询。");
        }
      }
      if (available("memory_note_read")) {
        try {
          const topics = store.topicNames();
          const refs = topics.filter(topic => topic.trim() === topic && topic.length <= MAX_TOPIC_LENGTH &&
            !/[<>\[\]\p{C}]/u.test(topic) && redactLikelySecrets(topic) === topic)
            .sort().map(topic => resourceRefText("note", topic));
          if (topics.length) {
            lines.push(`主题笔记共 ${topics.length} 项，以下列出 ${refs.length} 个可安全显示的引用。${available("memory_note_list") ? "完整索引见 memory_note_list。" : ""}`);
            lines.push(wrapUntrustedExternalData("topic-references", JSON.stringify(refs)));
          }
        } catch {
          lines.push("主题笔记索引读取失败，数量未知。");
        }
      }
      contributePromptSection(event, "owner_resources", lines.join("\n"));
    });
  };
}
