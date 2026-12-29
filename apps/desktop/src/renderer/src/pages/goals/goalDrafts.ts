import {
  durationUnitToMinutes,
  type GoalCurrencyPeriod,
  type GoalDurationUnit,
  type GoalMetricDirection,
  type GoalProgressInput,
  type GoalProgressSpec,
  type GoalRecord,
  type GoalStatus,
  type RhythmRecord,
  type RhythmSessionMode,
} from "@shared/domain";

export type GoalProgressKind = GoalProgressSpec["kind"];

export interface GoalDraft {
  readonly expectedUpdatedAt?: string;
  readonly id?: string;
  readonly title: string;
  readonly objective: string;
  readonly successCriteria: string;
  readonly boundaries: string;
  /** Legacy field preserved silently on existing rows; never edited in the converged Goal form. */
  readonly stage: string;
  readonly status: GoalStatus;
  readonly workspacePath: string | null;
  readonly threadId: string;
  readonly assets: GoalRecord["assets"];
  readonly progressKind: GoalProgressKind;
  readonly progressCurrent: string;
  readonly progressTarget: string;
  readonly progressStartValue: string;
  readonly progressCurrency: string;
  readonly progressPeriod: GoalCurrencyPeriod;
  readonly progressUnit: string;
  readonly progressDirection: GoalMetricDirection;
  readonly progressDurationUnit: GoalDurationUnit;
  readonly progressStartDate: string;
  readonly progressDeadline: string;
  readonly progressTargetDate: string;
}

function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function durationMinutesToDisplayInput(minutes: number, unit: GoalDurationUnit): string {
  switch (unit) {
    case "minutes":
      return String(Math.round(minutes));
    case "hours":
      return String(Math.round((minutes / 60) * 100) / 100);
    case "days":
      return String(Math.round((minutes / 1440) * 100) / 100);
  }
}

function parseRequiredNumber(raw: string, label: string): number {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`请填写${label}。`);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`${label}必须是有效数字。`);
  return parsed;
}

function parseOptionalNumber(raw: string, label: string, fallback: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(`${label}必须是有效数字。`);
  return parsed;
}

/** Builds a validated `GoalProgressInput` payload from the modal draft before saving. */
export function buildGoalProgressInputFromDraft(draft: GoalDraft): GoalProgressInput {
  const startDate = draft.progressStartDate.trim() || null;
  const deadline = draft.progressDeadline.trim() || null;
  switch (draft.progressKind) {
    case "currency": {
      const current = parseOptionalNumber(draft.progressCurrent, "当前金额", 0);
      const target = parseRequiredNumber(draft.progressTarget, "目标金额");
      const startValue = parseOptionalNumber(draft.progressStartValue, "起始金额", 0);
      const currency = draft.progressCurrency.trim().toUpperCase() || "CNY";
      return {
        spec: {
          kind: "currency",
          current,
          target,
          ...(startValue !== 0 ? { startValue } : {}),
          currency,
          period: draft.progressPeriod,
          ...(draft.progressDirection !== "increase" ? { direction: draft.progressDirection } : {}),
        },
        startDate,
        deadline,
      };
    }
    case "number": {
      const current = parseOptionalNumber(draft.progressCurrent, "当前数值", 0);
      const target = parseRequiredNumber(draft.progressTarget, "目标数值");
      const startValue = parseOptionalNumber(draft.progressStartValue, "起始数值", 0);
      const unit = draft.progressUnit.trim();
      if (!unit) throw new Error("请填写数量单位（如：本、个、kg、篇）。");
      return {
        spec: {
          kind: "number",
          current,
          target,
          ...(startValue !== 0 ? { startValue } : {}),
          unit,
          ...(draft.progressDirection !== "increase" ? { direction: draft.progressDirection } : {}),
        },
        startDate,
        deadline,
      };
    }
    case "duration": {
      const currentRaw = parseOptionalNumber(draft.progressCurrent, "当前时长", 0);
      const targetRaw = parseRequiredNumber(draft.progressTarget, "目标时长");
      return {
        spec: {
          kind: "duration",
          currentMinutes: durationUnitToMinutes(currentRaw, draft.progressDurationUnit),
          targetMinutes: durationUnitToMinutes(targetRaw, draft.progressDurationUnit),
          displayUnit: draft.progressDurationUnit,
        },
        startDate,
        deadline,
      };
    }
    case "date": {
      const s = draft.progressStartDate.trim();
      const t = draft.progressTargetDate.trim();
      if (!s || !t) throw new Error("请填写日期目标的开始日期与目标日期（YYYY-MM-DD）。");
      return {
        spec: {
          kind: "date",
          startDate: s,
          targetDate: t,
        },
      };
    }
    case "tasks":
      return {
        spec: { kind: "tasks" },
        startDate,
        deadline,
      };
  }
}

export interface RhythmDraft {
  readonly id?: string;
  readonly partnerId?: string;
  readonly title: string;
  readonly cronExpr: string;
  readonly runOnce: boolean;
  readonly runAt: string | null;
  /** Pure Tick target (`task:<id>` | `goal:<id>` | "" for legacy standalone prompt). */
  readonly targetRef: string;
  readonly timezone: string;
  readonly timeoutMinutes: string;
  readonly goalId: string;
  readonly sessionMode: RhythmSessionMode;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt: string | null;
  readonly nextRunAt: string | null;
  readonly consecutiveFailures: number;
  readonly lastError?: string | null;
  readonly dedupeKey?: string;
}

/** A blank goal, with the same defaults the dialog shows for a new one. */
export function newGoalDraft(): GoalDraft {
  return {
    title: "",
    objective: "",
    successCriteria: "",
    boundaries: "",
    stage: "",
    status: "active",
    workspacePath: null,
    threadId: "",
    assets: [],
    progressKind: "tasks",
    progressCurrent: "0",
    progressTarget: "",
    progressStartValue: "",
    progressCurrency: "CNY",
    progressPeriod: "total",
    progressUnit: "本",
    progressDirection: "increase",
    progressDurationUnit: "hours",
    progressStartDate: todayIsoDate(),
    progressDeadline: "",
    progressTargetDate: "",
  };
}

export function goalDraftFrom(goal: GoalRecord): GoalDraft {
  const progress = goal.progress ?? null;
  const spec = progress?.spec;
  const base: GoalDraft = {
    id: goal.id,
    expectedUpdatedAt: goal.updatedAt,
    title: goal.title,
    objective: goal.objective,
    successCriteria: goal.successCriteria,
    boundaries: goal.boundaries,
    stage: goal.stage,
    status: goal.status,
    workspacePath: goal.workspacePath,
    threadId: goal.threadId,
    assets: goal.assets,
    progressKind: spec?.kind ?? "tasks",
    progressCurrent: "0",
    progressTarget: "",
    progressStartValue: "",
    progressCurrency: "CNY",
    progressPeriod: "total",
    progressUnit: "本",
    progressDirection: "increase",
    progressDurationUnit: "hours",
    progressStartDate: progress?.startDate ?? "",
    progressDeadline: progress?.deadline ?? "",
    progressTargetDate: "",
  };
  if (!spec) return base;
  switch (spec.kind) {
    case "currency":
      return {
        ...base,
        progressCurrent: String(spec.current),
        progressTarget: String(spec.target),
        progressStartValue: spec.startValue !== undefined ? String(spec.startValue) : "",
        progressCurrency: spec.currency,
        progressPeriod: spec.period ?? "total",
        progressDirection: spec.direction ?? "increase",
      };
    case "number":
      return {
        ...base,
        progressCurrent: String(spec.current),
        progressTarget: String(spec.target),
        progressStartValue: spec.startValue !== undefined ? String(spec.startValue) : "",
        progressUnit: spec.unit,
        progressDirection: spec.direction ?? "increase",
      };
    case "duration":
      return {
        ...base,
        progressCurrent: durationMinutesToDisplayInput(spec.currentMinutes, spec.displayUnit),
        progressTarget: durationMinutesToDisplayInput(spec.targetMinutes, spec.displayUnit),
        progressDurationUnit: spec.displayUnit,
      };
    case "date":
      return {
        ...base,
        progressStartDate: spec.startDate,
        progressTargetDate: spec.targetDate,
      };
    case "tasks":
      return base;
  }
}

export function newRhythmDraft(): RhythmDraft {
  return {
    title: "",
    cronExpr: "0 9 * * *",
    runOnce: false,
    runAt: null,
    targetRef: "",
    timezone: "",
    timeoutMinutes: "",
    goalId: "__none__",
    sessionMode: "dedicated",
    prompt: "",
    enabled: true,
    lastRunAt: null,
    nextRunAt: null,
    consecutiveFailures: 0,
    lastError: null,
  };
}

export function rhythmDraftFrom(rhythm: RhythmRecord): RhythmDraft {
  return {
    id: rhythm.id,
    partnerId: rhythm.partnerId ?? "boss",
    title: rhythm.title,
    cronExpr: rhythm.cronExpr,
    runOnce: rhythm.runOnce === true,
    runAt: rhythm.runAt ?? null,
    targetRef: rhythm.targetRef ?? "",
    timezone: rhythm.timezone ?? "",
    timeoutMinutes: rhythm.timeoutMinutes ? String(rhythm.timeoutMinutes) : "",
    goalId: rhythm.goalId ?? "__none__",
    sessionMode: rhythm.sessionMode ?? "dedicated",
    prompt: rhythm.prompt,
    enabled: rhythm.enabled,
    lastRunAt: rhythm.lastRunAt,
    nextRunAt: rhythm.nextRunAt,
    consecutiveFailures: rhythm.consecutiveFailures,
    lastError: rhythm.lastError,
    dedupeKey: rhythm.dedupeKey,
  };
}
