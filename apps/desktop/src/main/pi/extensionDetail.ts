import { resolve, sep } from "node:path";
import type { ManagedExtensionInfo } from "@shared/domain";
import type { ExtensionConfigPanelSnapshot, HostToolMetadata, InboxSourceStatus } from "@shared/hostBridge";
import type { ManagedExtensionDetail } from "@shared/pluginManagement";
import type { DiscoveredSkillInfo } from "./skillOrigins";

function isUnder(filePath: string, root: string): boolean {
  const target = resolve(filePath);
  const base = resolve(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

export interface ExtensionDetailInput {
  readonly info: ManagedExtensionInfo;
  readonly tools: readonly HostToolMetadata[];
  readonly skills: readonly DiscoveredSkillInfo[];
  readonly inboxSources: readonly InboxSourceStatus[];
  readonly configPanels: readonly ExtensionConfigPanelSnapshot[];
}

/**
 * The detail page's data, assembled from what the host already holds: the listing row, the tools
 * each extension registered, its skills, its inbox source and its config panel. Pure, so a test can
 * assert what a page will show without starting an app.
 */
export function buildExtensionDetail(input: ExtensionDetailInput): ManagedExtensionDetail {
  const { info } = input;
  const root = info.installedPath ?? null;
  return {
    info,
    tools: input.tools
      .filter((tool) => tool.extensionId === info.name)
      .map((tool) => ({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
        ...(tool.inputSchemaTruncated ? { inputSchemaTruncated: true } : {}),
        ...(tool.exposure ? { exposure: tool.exposure } : {}),
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      })),
    skills: input.skills
      .filter((skill) => root !== null && isUnder(skill.path, root))
      .map((skill) => ({ name: skill.name, description: skill.description, path: skill.path, ownerName: skill.ownerName ?? null })),
    inboxSource: input.inboxSources.find((source) => source.extensionId === info.name) ?? null,
    configPanel: input.configPanels.find((panel) => panel.extensionId === info.name) ?? null,
    installedPath: root,
    installSource: info.installSource ?? null,
    hostFacets: info.hostFacets ?? [],
  };
}
