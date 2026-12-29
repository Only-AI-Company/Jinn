import { createHash } from "node:crypto";
import type { GoalRecord } from "@shared/domain";

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function charter({ title, objective, successCriteria, boundaries, workspacePath, assets }: GoalRecord) {
  const content = {
    title,
    objective,
    successCriteria,
    boundaries,
    workspacePath,
    assets: assets.map(({ label, kind, target }) => ({ label, kind, target })),
  };
  return { content, digest: digest(content) };
}
