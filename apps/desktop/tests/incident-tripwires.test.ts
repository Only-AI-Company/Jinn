import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { expectLog } from "./helpers/strictLogs";
import {
  IncidentRecorder,
  createTurnIncidentObserver,
  detectOrphanPartnerJobs,
  type IncidentBundleSummary,
  type IncidentCaptureInput,
} from "../src/main/lifecycle/incidentBundle";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Runtime Tripwires & Incident Bundle", () => {
  it("writes redacted JSON incident bundles with agent handoff metadata and never leaks secrets", () => {
    const dir = makeTempDir("jinn-inc-redact-");
    const incidentsDir = join(dir, "incidents");
    const captured: IncidentBundleSummary[] = [];
    const recorder = new IncidentRecorder({
      incidentsDir,
      appVersion: "2.0.0-test",
      onCaptured: (bundle) => captured.push(bundle),
    });

    const summary = recorder.capture({
      kind: "silent_or_uncaught_error",
      severity: "error",
      source: "partnerManager.executeJob",
      summary: "failed with api_key=sk-live-secret1234567890abcdef",
      threadId: "thr-1",
      jobId: "job-1",
      partnerId: "worker-acp",
      externalSessionId: "ext-99",
      error: new Error("Authorization: Bearer sk-ant-secret9876543210abcdef\nsecond line"),
      details: {
        note: "password=SuperSecretPass99\nline2",
        apiKey: "PlainValueSecret42",
      },
    });

    expect(summary).not.toBeNull();
    expect(captured).toHaveLength(1);
    expect(existsSync(summary!.filePath)).toBe(true);

    const raw = readFileSync(summary!.filePath, "utf8");
    expect(raw).not.toContain("sk-live-secret1234567890abcdef");
    expect(raw).not.toContain("sk-ant-secret9876543210abcdef");
    expect(raw).not.toContain("SuperSecretPass99");
    expect(raw).not.toContain("PlainValueSecret42");
    expect(raw).toContain("[REDACTED:");

    const parsed = JSON.parse(raw) as {
      schemaVersion: number;
      kind: string;
      identifiers: { jobId: string; externalSessionId: string };
      agentHandoff: string;
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.kind).toBe("silent_or_uncaught_error");
    expect(parsed.identifiers.jobId).toBe("job-1");
    expect(parsed.identifiers.externalSessionId).toBe("ext-99");
    expect(parsed.agentHandoff).toContain("redacted incident bundle");
  });

  it("deduplicates repeated tripwires within cooldown and prunes old bundles beyond maxBundles", () => {
    const dir = makeTempDir("jinn-inc-prune-");
    const incidentsDir = join(dir, "incidents");
    let clock = 1_700_000_000_000;
    const recorder = new IncidentRecorder({
      incidentsDir,
      cooldownMs: 60_000,
      maxBundles: 2,
      now: () => clock,
    });

    const first = recorder.capture({
      kind: "state_anomaly",
      severity: "warn",
      source: "acpRuntime.onStall",
      summary: "stalled #1",
      dedupeKey: "stall:job-1",
    });
    const dup = recorder.capture({
      kind: "state_anomaly",
      severity: "warn",
      source: "acpRuntime.onStall",
      summary: "stalled #1 duplicate",
      dedupeKey: "stall:job-1",
    });
    expect(first).not.toBeNull();
    expect(dup).toBeNull();

    clock += 61_000;
    const second = recorder.capture({
      kind: "state_anomaly",
      severity: "warn",
      source: "acpRuntime.onStall",
      summary: "stalled #2",
      dedupeKey: "stall:job-2",
    });
    clock += 1_000;
    const third = recorder.capture({
      kind: "state_anomaly",
      severity: "warn",
      source: "acpRuntime.onStall",
      summary: "stalled #3",
      dedupeKey: "stall:job-3",
    });
    expect(second).not.toBeNull();
    expect(third).not.toBeNull();

    const files = readdirSync(incidentsDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(2);
    expect(existsSync(first!.filePath)).toBe(false);
  });

  it("createTurnIncidentObserver trips on repeated stream retries (>=2) and forced stops, ignoring clean turns", async () => {
    const captured: IncidentCaptureInput[] = [];
    const observer = createTurnIncidentObserver(
      (input) => {
        captured.push(input);
      },
      { threadId: "thr-obs", partnerId: "boss" },
    );

    const baseTelemetry = {
      threadId: "thr-obs",
      partnerId: "boss",
      triggerSource: "user" as const,
      modelId: "claude-sonnet",
      startContextTokens: 110_000,
      totalInputTokens: 110_000,
      totalOutputTokens: 500,
      toolCalls: 2,
      toolErrors: 0,
      blockedToolCalls: 0,
      rejectedToolCalls: 0,
      status: "completed" as const,
      durationMs: 12_000,
      turnId: "turn-1",
      startedAt: "2026-12-24T00:00:00.000Z",
      finishedAt: "2026-12-24T00:00:12.000Z",
    };

    // Single transient retry -> no incident.
    await observer.onFinish?.(
      { ...baseTelemetry, errorBreakdownJson: JSON.stringify({ model_retry: 1 }) },
      { status: "completed" },
    );
    expect(captured).toHaveLength(0);

    // Repeated retries (>=2) + forced_stop -> triggers both tripwires.
    await observer.onFinish?.(
      {
        ...baseTelemetry,
        status: "failed",
        errorBreakdownJson: JSON.stringify({ model_retry: 3, model_retry_stream_interrupted: 3, forced_stop: 1 }),
      },
      { status: "failed", error: "stream interrupted 3 times" },
    );
    expect(captured.map((c) => c.kind)).toEqual(["repeated_stream_retry", "state_anomaly"]);
    expect(captured[0]?.severity).toBe("error");
    expect(captured[0]?.details).toMatchObject({ startContextTokens: 110_000 });
  });

  it("detectOrphanPartnerJobs flags only unmonitored running rows and never throws on unwritable dirs", () => {
    const captured: IncidentCaptureInput[] = [];
    const orphans = detectOrphanPartnerJobs(
      [
        { id: "job-live", partnerId: "p1", status: "running" },
        { id: "job-orphan", partnerId: "p2", status: "running" },
        { id: "job-queued", partnerId: "p3", status: "queued" },
      ],
      (id) => id === "job-live",
      (input) => {
        captured.push(input);
      },
    );

    expect(orphans).toEqual(["job-orphan"]);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.kind).toBe("orphan_partner_job");
    expect(captured[0]?.jobId).toBe("job-orphan");

    // Unwritable path (file occupies incidentsDir): capture must fail gracefully without throwing.
    expectLog("Failed to persist incident bundle");
    const dir = makeTempDir("jinn-inc-unwritable-");
    const occupiedFile = join(dir, "occupied");
    writeFileSync(occupiedFile, "not a dir", "utf8");
    const recorder = new IncidentRecorder({ incidentsDir: occupiedFile });
    expect(() =>
      recorder.capture({
        kind: "state_anomaly",
        severity: "warn",
        source: "test",
        summary: "should not throw",
      }),
    ).not.toThrow();
  });
});
