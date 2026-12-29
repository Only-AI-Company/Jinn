import type { PartnerConfig } from "./domain";

/**
 * The token every piece of copy uses for the main agent's chosen name. A person can rename their
 * agent; writing "老板" or "主 Agent" into a button would then be a name they never chose.
 */
export const AGENT_NAME_TOKEN = "{{agent}}";

/** What the person calls their main agent, as settings hold it. */
export function mainAgentName(partners: readonly PartnerConfig[]): string {
  const name = partners.find((partner) => partner.role === "boss")?.name.trim();
  return name || "主 Agent";
}

/** Fills `{{agent}}` in a sentence with the name the person gave their main agent. */
export function withAgentName(template: string, name: string): string {
  return template.split(AGENT_NAME_TOKEN).join(name);
}
