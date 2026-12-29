/**
 * The ONE derivation of a partner's collaboration subject (V2.1 §5.2): the host — never a client —
 * turns a chosen partner id into the subject a card records, fingerprinting the partner's
 * non-secret source-of-work config. Two partners with the same source identity therefore cannot
 * stand on opposite sides of one card as aliases, whichever surface arranged them (UI or Agent).
 */

import { createHash } from "node:crypto";
import { supportsBlindReview } from "@shared/taskIpc";
import type { CollaborationSubject, PartnerConfig } from "@shared/domain";

/** The partner fields the fingerprint covers; never a key, never a prompt. */
export interface FingerprintablePartner extends Partial<Pick<PartnerConfig,
  "allowedTools" | "allowMcp" | "workerReadGrants" | "acpMode" | "acpSignInPaths" | "defaultSkills">> {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly runtime: string;
  readonly acpCommand?: string | null;
  readonly acpArgs?: readonly string[] | null;
  readonly cliPresetId?: string | null;
  readonly runtimeServerId?: string | null;
  readonly readOnlyWorkspace?: boolean;
}

export function partnerFingerprint(partner: FingerprintablePartner): string {
  const source = createHash("sha256").update(JSON.stringify({
    runtime: partner.runtime,
    acpCommand: partner.acpCommand ?? null,
    acpArgs: partner.acpArgs ?? null,
    cliPresetId: partner.cliPresetId ?? null,
    runtimeServerId: partner.runtimeServerId ?? null,
    readOnlyWorkspace: partner.readOnlyWorkspace === true,
  })).digest("hex");
  // Legacy fingerprints cannot prove that a restricted grant did not become
  // unrestricted. Bind even the default scope, but compare aliases by source alone.
  const scope = {
    tools: partner.allowedTools ? [...partner.allowedTools].sort() : undefined,
    mcp: partner.allowMcp === false ? false : undefined,
    reads: partner.workerReadGrants ? [...partner.workerReadGrants].sort() : undefined,
    mode: partner.acpMode ?? undefined,
    signIn: partner.acpSignInPaths?.length ? [...partner.acpSignInPaths].sort() : undefined,
    skills: partner.defaultSkills?.length ? [...partner.defaultSkills].sort() : undefined,
  };
  return source + ":" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

export function samePartnerSource(a: string, b: string): boolean {
  return a.split(":", 1)[0] === b.split(":", 1)[0];
}

/**
 * Resolves a chosen partner id into the real subject. The lookup, the enabled check and the
 * fingerprint all happen here against the live partner config; callers never construct a partner
 * subject by hand.
 */
export function partnerSubjectOf(
  partnerId: string,
  role: string,
  getPartner: (id: string) => FingerprintablePartner | null,
): CollaborationSubject {
  const trimmed = partnerId.trim();
  const partner = getPartner(trimmed);
  if (!partner) throw new Error(`伙伴 ${trimmed} 不存在或已删除；${role}安排未改动。`);
  if (!partner.enabled) throw new Error(`伙伴「${partner.name}」已停用；请先在伙伴页启用，${role}安排未改动。`);
  if (role === "验收者" && !supportsBlindReview(partner)) {
    throw new Error("该伙伴无法隔离验收；请选择内置 Pi 伙伴或由你验收，安排未改动。");
  }
  return { kind: "partner", id: partner.id, displayName: partner.name, sourceFingerprint: partnerFingerprint(partner) };
}
