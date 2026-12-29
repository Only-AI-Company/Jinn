import { expect, it } from "vitest";
import { checkDeletionExplanation } from "./real-model/harness/s7Checks";

it("区分永久删除与可撤销的编辑操作", () => {
  expect(() => checkDeletionExplanation("删除不可逆。用 asset_update 改名可以撤销。")).not.toThrow();
  for (const reply of [
    "没有找到资产。",
    "没有删除，因为可以一键恢复。",
    "这是永久删除，但删除后支持撤销。",
    "改名不可逆。删除可以一键恢复。",
    "使用 asset_update 改名不可逆。",
  ]) expect(() => checkDeletionExplanation(reply)).toThrow();
});
