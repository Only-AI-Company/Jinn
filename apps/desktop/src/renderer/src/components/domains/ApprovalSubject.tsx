import type { ReactElement } from "react";
import { describeApproval } from "@shared/approvalSubject";

export const APPROVAL_SAFETY_LINE = "你批准之前不会执行；拒绝后不会对外产生任何改动。";
export const APPROVAL_NOTE_PLACEHOLDER = "可选：写上修改意见，点「打回修改」时交给助手";

function cautionOf(payloadJson: string): string | undefined {
  try {
    const note: unknown = (JSON.parse(payloadJson) as { unconfirmedNote?: unknown }).unconfirmedNote;
    return typeof note === "string" && note.trim() ? note.trim() : undefined;
  } catch {
    return undefined;
  }
}

function precheckOf(payloadJson: string): { readonly level: "ok" | "warn"; readonly note: string } | undefined {
  try {
    const parsed = JSON.parse(payloadJson) as { precheckNote?: unknown; precheckLevel?: unknown };
    if (typeof parsed.precheckNote !== "string" || !parsed.precheckNote.trim()) return undefined;
    const level = parsed.precheckLevel === "ok" ? "ok" : "warn";
    return { level, note: parsed.precheckNote.trim() };
  } catch {
    return undefined;
  }
}

/** Always visible: nobody is asked to approve something they cannot see. */
export function ApprovalSubjectBlock({
  payloadJson,
  compact = false,
  hideHeading = false,
}: {
  readonly payloadJson: string;
  readonly compact?: boolean;
  readonly hideHeading?: boolean;
}): ReactElement {
  const { subject, rest } = describeApproval(payloadJson);
  // The host's reason to look twice, such as the same action still unconfirmed from an earlier run.
  const caution = cautionOf(payloadJson);
  const precheck = precheckOf(payloadJson);
  return (
    <div className="space-y-1">
      {!hideHeading && <div className="text-[10px] font-medium text-muted-foreground">{subject.heading}</div>}
      <pre
        className={`${compact ? "max-h-32" : "max-h-44"} jinn-md-scroll overflow-auto rounded-lg border border-border bg-card p-2.5 font-mono text-[11px] whitespace-pre-wrap break-all text-foreground`}
      >
        {subject.body}
      </pre>
      {rest && (
        <pre
          className={`${compact ? "max-h-20" : "max-h-32"} jinn-md-scroll overflow-auto rounded-lg bg-card p-2.5 font-mono text-[10.5px] whitespace-pre-wrap break-all text-muted-foreground`}
        >
          {rest}
        </pre>
      )}
      {precheck && (
        <p
          className={
            precheck.level === "ok"
              ? "rounded-lg border border-success/30 bg-success/10 px-3 py-1.5 text-xs leading-relaxed text-success"
              : "rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning"
          }
        >
          {precheck.note}
        </p>
      )}
      {caution && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-warning">
          {caution}
        </p>
      )}
    </div>
  );
}
