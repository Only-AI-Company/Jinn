import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  decodedImageBytes,
  getJinnHostBridge,
  headOf,
  overTextBudget,
  oversizedImageNote,
  oversizedTextNote,
  sessionOfCtx,
  TOOL_IMAGE_BUDGET_BYTES,
  TOOL_TEXT_BUDGET_BYTES,
  utf8Bytes,
} from "../../host-sdk/src/index";

/** What a call that did its work and returned nothing says, so that it does not read as a loss. */
const EMPTY_RESULT_TEXT = "这一步执行完成，没有返回文字。";

/**
 * What replaces a tool output whose secrets could not be redacted (vault locked). Fail-closed:
 * the original text never reaches the model or disk. Says what happened, what to do, what is safe.
 */
const UNREDACTABLE_OUTPUT_NOTE =
  "[工具输出已被安全拦截] 这段输出疑似包含密钥，且凭据金库当前处于锁定状态，无法完成脱敏检查；原文已被丢弃，也没有写入任何文件。请先在设置中解锁凭据金库后重试该工具；本条说明本身不包含任何密钥内容。";

const UNREDACTABLE_RECEIPT_PLACEHOLDER =
  "[回执疑似包含密钥，且凭据金库处于锁定状态无法脱敏；原文未落盘。]";

function deepFreeze(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen);
  } else {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v, seen);
  }
  Object.freeze(value);
}

/**
 * Standard Pi 1.8.0 Extension: Jinn Safety Boundary (Strictly 3 Hard Redlines).
 *
 * Delegates redline evaluation to the single authoritative Host trust root
 * (`HostBridge.safety.evaluateToolCall`), while dynamic tool risk classification
 * is contributed by individual extensions via `HostBridge.safety.registerRiskClassifier`.
 */
export default function jinnSafetyExtension(pi: ExtensionAPI): void {
  const approvedCalls = new Map<
    string,
    { readonly approvalId: string; readonly idempotencyKey: string; readonly summary: string }
  >();

  /**
   * Which run of this session is going: how many entries its file held when the run began, and which
   * session file. Read from the file rather than counted in memory, so it is the same after a reload,
   * a restart or a session rebuilt from the pool — and a boss's run never shares a key with a worker's.
   */
  let runKey = "";

  pi.on("agent_start", (_event, ctx) => {
    // F-39（S6）: agent_start 一次性快照——run 中 entries 变化不影响已取值；幂等窗口以 run 为界。
    runKey = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getEntries().length}`;
  });

  pi.on("agent_settled", async (_event, ctx) => {
    // Every result of the run is in; an approval left here was for a call that never ran.
    approvedCalls.clear();
    // A stale ctx means the session was taken apart, and the host ended this run as it retired the
    // session — taking back its cards and its trust record. It is not ended again: the same
    // conversation may already be running a new turn, whose cards are not this run's to take.
    const session = sessionOfCtx(ctx);
    if (!session) return;
    await getJinnHostBridge()?.safety.endRun(session);
  });

  pi.on("tool_call", async (event, ctx) => {
    const bridge = getJinnHostBridge();
    // Fail-closed: without the host there is no way to check a call, so no call runs.
    if (!bridge) {
      return {
        block: true,
        reason:
          "Jinn 的安全检查没有连上宿主，这次工具调用没有执行。请重启应用后再试；如果反复出现，请到「设置 → 插件」查看扩展状态。你的文件和账号都没有被改动。",
      };
    }

    const toolInfo = pi.getAllTools().find((t) => t.name === event.toolName);
    const input = (event.input ?? {}) as Record<string, unknown>;

    const evaluation = await bridge.safety.evaluateToolCall({
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input,
      cwd: ctx.cwd,
      annotations: toolInfo?.annotations,
      runKey,
    });

    // In-place rewrite so the exact canonical path inspected by Host is the exact path executed by Pi's tool.
    if (evaluation.rewrittenPath !== undefined && typeof event.input === "object" && event.input !== null) {
      (event.input as Record<string, unknown>).path = evaluation.rewrittenPath;
    }

    if (!evaluation.allow) {
      return {
        block: true,
        reason: evaluation.reason ?? `安全红线已拦截工具调用：${event.toolName}`,
      };
    }

    // Restore scoped `[REDACTED:<KIND>_<id>]` placeholders inside authorized local tool inputs
    // (`write`/`edit` and trusted/approved local shell). Runs on Pi's cloned `validatedArgs` so
    // the model transcript / JSONL on disk remains strictly redacted, and BEFORE `deepFreeze`.
    if (typeof event.input === "object" && event.input !== null && bridge.safety.restoreToolInput) {
      const restored = await bridge.safety.restoreToolInput({
        sessionId: ctx.sessionManager.getSessionId(),
        sessionFile: ctx.sessionManager.getSessionFile(),
        toolName: event.toolName,
        input: event.input as Record<string, unknown>,
        approvedByOwner: Boolean(evaluation.approvalId),
      });
      if (restored) {
        const target = event.input as Record<string, unknown>;
        for (const [k, v] of Object.entries(restored)) {
          target[k] = v;
        }
        if (evaluation.rewrittenPath !== undefined) {
          target.path = evaluation.rewrittenPath;
        }
      }
    }

    if (evaluation.idempotencyKey && evaluation.actionSummary) {
      // Lock approved outward arguments so no downstream extension's `tool_call` hook can silently
      // alter recipients, commands, or payloads after the person approved them.
      deepFreeze(event.input);
      approvedCalls.set(event.toolCallId, {
        approvalId: evaluation.approvalId ?? "",
        idempotencyKey: evaluation.idempotencyKey,
        summary: evaluation.actionSummary,
      });
    }

    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const bridge = getJinnHostBridge();
    if (!bridge) return undefined;

    // Promote extension results that declare `details: { ok: false }` onto Pi's native `isError`
    // path so UI, model, outward audit, and telemetry all observe the same failure (21).
    const promotedError =
      !event.isError &&
      event.details !== null &&
      typeof event.details === "object" &&
      !Array.isArray(event.details) &&
      (event.details as Record<string, unknown>).ok === false;
    const effectiveIsError = event.isError || promotedError;

    const sessionId = typeof ctx.sessionManager?.getSessionId === "function" ? ctx.sessionManager.getSessionId() : undefined;
    const sessionFile = typeof ctx.sessionManager?.getSessionFile === "function" ? ctx.sessionManager.getSessionFile() : undefined;
    const scopeId = sessionId
      ? typeof bridge.resolveThreadId === "function"
        ? bridge.resolveThreadId(sessionId, sessionFile)
        : sessionId
      : undefined;
    const approvedMeta = approvedCalls.get(event.toolCallId);
    if (approvedMeta) {
      approvedCalls.delete(event.toolCallId);
      const rawReceipt = event.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .slice(0, 2000);
      // Redact BEFORE the receipt reaches the audit boundary; an unredactable receipt is stored
      // as a safe placeholder so the idempotency lock still lands without leaking secrets.
      let receiptText = rawReceipt;
      try {
        receiptText = await bridge.safety.redactSecrets(rawReceipt, scopeId);
      } catch {
        receiptText = UNREDACTABLE_RECEIPT_PLACEHOLDER;
      }
      await bridge.safety
        .finishApprovedToolCall({
          sessionId: ctx.sessionManager.getSessionId(),
          sessionFile: ctx.sessionManager.getSessionFile(),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          approvalId: approvedMeta.approvalId,
          idempotencyKey: approvedMeta.idempotencyKey,
          targetSummary: approvedMeta.summary,
          isError: effectiveIsError,
          receiptPreview: receiptText,
        })
        .catch((err: unknown) => {
          console.warn(
            `[Jinn Safety] failed to finish action audit for ${event.toolName} (${approvedMeta.idempotencyKey}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    // Redline 3: secret redaction. Redaction failure is fail-closed: the part is replaced by a safe
    // note and the raw text never reaches the disk.
    //
    // And no return larger than the model can take in one piece (`toolResultBudget.ts` in the host
    // SDK, the one place these numbers live). Over the budget, the model gets the start and the end,
    // where the whole of it is saved, and how to read on without meeting this again — the read tool
    // pages within the same budget. An image over its budget is not sent and the model is told how
    // to get a smaller one. This is where every tool's return passes, browser ones included.
    let changed = false;
    let nextContent = await Promise.all(
      event.content.map(async (part) => {
        if (part.type === "image") {
          const bytes = decodedImageBytes(typeof part.data === "string" ? part.data : "");
          if (bytes <= TOOL_IMAGE_BUDGET_BYTES) return part;
          changed = true;
          return {
            type: "text" as const,
            text: oversizedImageNote({ bytes, filePath: null, howToShrink: "降低分辨率、缩小范围，或换成 jpeg。" }),
          };
        }
        if (part.type !== "text") return part;
        let text: string;
        try {
          text = await bridge.safety.redactSecrets(part.text, scopeId);
        } catch {
          changed = true;
          return { ...part, text: UNREDACTABLE_OUTPUT_NOTE };
        }
        if (text !== part.text) changed = true;

        if (overTextBudget(text)) {
          changed = true;
          try {
            const spilled = await bridge.safety.spillLargeOutput(event.toolName, text);
            text = oversizedTextNote(text, { totalBytes: spilled.totalBytes, filePath: spilled.blobPath });
          } catch {
            text = oversizedTextNote(text, { totalBytes: utf8Bytes(text), filePath: null });
          }
        }
        return { ...part, text };
      }),
    );

    // A call that did its work and returned nothing says so: an empty result reads as a loss, and a
    // model service may refuse it outright. Only when nothing at all came back — an image is a result.
    if (!effectiveIsError && !nextContent.some((part) => part.type === "image" || (part.type === "text" && part.text.trim() !== ""))) {
      changed = true;
      nextContent = [...nextContent.filter((part) => part.type !== "text"), { type: "text" as const, text: EMPTY_RESULT_TEXT }];
    }

    const detailsState = { changed: false };
    const redactAndCapValue = async (value: unknown, depth = 0): Promise<unknown> => {
      if (depth > 8 || value === null || value === undefined) return value;
      if (typeof value === "string") {
        let out: string;
        try {
          out = await bridge.safety.redactSecrets(value, scopeId);
        } catch {
          detailsState.changed = true;
          return UNREDACTABLE_OUTPUT_NOTE;
        }
        if (overTextBudget(out)) {
          out = `${headOf(out, TOOL_TEXT_BUDGET_BYTES)}\n[details truncated]`;
          detailsState.changed = true;
        }
        if (out !== value) detailsState.changed = true;
        return out;
      }
      if (Array.isArray(value)) {
        return Promise.all(value.map((item) => redactAndCapValue(item, depth + 1)));
      }
      if (typeof value === "object") {
        const result: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          result[k] = await redactAndCapValue(v, depth + 1);
        }
        return result;
      }
      return value;
    };

    const nextDetails =
      event.details !== undefined ? await redactAndCapValue(event.details) : undefined;
    const rawStructured = (event as { readonly structuredContent?: unknown }).structuredContent;
    const nextStructured =
      rawStructured !== undefined ? await redactAndCapValue(rawStructured) : undefined;

    if (!changed && !detailsState.changed && !promotedError) return undefined;
    return {
      ...(changed ? { content: nextContent } : {}),
      ...(detailsState.changed && event.details !== undefined ? { details: nextDetails } : {}),
      ...(detailsState.changed && rawStructured !== undefined ? { structuredContent: nextStructured as never } : {}),
      ...(promotedError ? { isError: true } : {}),
    };
  });
}
