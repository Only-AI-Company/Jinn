import type { Client } from "@libsql/client";
import type { TurnObserver } from "../pi/turnRunner";

/**
 * Pure cost accounting for display and telemetry. Owner ruling 2026-12-19 (S1 松绑): nothing here
 * stops, blocks or throttles a run — no per-run or daily caps, no claim gates, no token ceilings.
 * The configured budget stays a settings value the pages may show; enforcement is gone.
 */

/** Per-million-token USD pricing shape matching Pi's `RuntimeModel["cost"]`. */
export interface ModelPricing {
  readonly input?: number;
  readonly output?: number;
}

const COST_PRECISION = 1_000_000;

function roundCost(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * COST_PRECISION) / COST_PRECISION;
}

/**
 * Estimates USD cost for one run from token counts and per-million-token model pricing.
 * Returns `0` when pricing is absent or unconfigured (never guesses synthetic prices).
 */
export function computeCostUsd(
  inputTokens: number,
  outputTokens: number,
  pricing?: ModelPricing | null,
): number {
  if (!pricing) return 0;
  const inputRate = typeof pricing.input === "number" && Number.isFinite(pricing.input) && pricing.input > 0 ? pricing.input : 0;
  const outputRate = typeof pricing.output === "number" && Number.isFinite(pricing.output) && pricing.output > 0 ? pricing.output : 0;
  if (inputRate === 0 && outputRate === 0) return 0;
  const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : 0;
  return roundCost((safeIn * inputRate + safeOut * outputRate) / 1_000_000);
}

/** Local-timezone midnight (`00:00:00.000`) as an ISO string for daily aggregation queries. */
export function localDayStartIso(now: Date = new Date()): string {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  return start.toISOString();
}

/** Sums estimated USD cost recorded in `run_telemetry` since `sinceIso`. */
export async function sumCostSince(client: Client, sinceIso: string): Promise<number> {
  const res = await client.execute({
    sql: "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM run_telemetry WHERE created_at >= ?",
    args: [sinceIso],
  });
  const raw = res.rows[0]?.total;
  const num = typeof raw === "number" ? raw : Number(raw ?? 0);
  return roundCost(num);
}

/** Formats a USD figure concisely for user-facing display. */
export function formatUsd(amount: number): string {
  return `$${roundCost(amount).toFixed(4)}`;
}

/**
 * `TurnObserver` that records each turn's estimated USD cost into telemetry at settlement.
 * Accounting only: it never asks the runner to stop.
 */
export function createRunCostObserver(options: {
  readonly pricing?: ModelPricing | null;
}): TurnObserver {
  return {
    onFinish(telemetry) {
      return {
        patch: {
          costUsd: computeCostUsd(telemetry.totalInputTokens, telemetry.totalOutputTokens, options.pricing),
        },
      };
    },
  };
}
