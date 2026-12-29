import { describe, expect, it } from "vitest";
import { resolveThinkingLevelForTier, type RuntimeModel } from "../src/main/providers/modelPolicy";

/**
 * A model that reasons in two steps only — low and high — and says so: `medium` maps to nothing.
 * glm-5.3-flash is one, and it is the model a person's interactive turns run on.
 */
const twoStepModel = { id: "glm-5.3-flash", reasoning: true, thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high" } } as unknown as RuntimeModel;
const freeModel = { id: "some-reasoner", reasoning: true } as unknown as RuntimeModel;

describe("how much a turn thinks", () => {
  it("lets a person's own turn think in full when the model has no middle step", () => {
    // Until 2026-12-18 the order fell from the missing `medium` to `low`: interactive turns on such a
    // model thought less than before the remediation (which had forced them to `high`), and the first
    // real-model run showed it — no look at the machine, no relation made.
    expect(resolveThinkingLevelForTier(twoStepModel, "reasoning")).toBe("high");
    expect(resolveThinkingLevelForTier(twoStepModel, "critical")).toBe("high");
  });

  it("keeps routine runs quick, and a model with a middle step in the middle", () => {
    expect(resolveThinkingLevelForTier(twoStepModel, "fast")).toBe("low");
    expect(resolveThinkingLevelForTier(freeModel, "reasoning")).toBe("medium");
    expect(resolveThinkingLevelForTier(freeModel, "fast")).toBe("low");
    expect(resolveThinkingLevelForTier(freeModel, "critical")).toBe("high");
  });

  it("never thinks for a model that cannot, and takes what the person chose", () => {
    expect(resolveThinkingLevelForTier({ id: "plain", reasoning: false } as unknown as RuntimeModel, "reasoning")).toBe("off");
    expect(resolveThinkingLevelForTier(twoStepModel, "reasoning", "low")).toBe("low");
    // A choice the model does not have is not passed on for the engine to clamp somewhere else.
    expect(resolveThinkingLevelForTier(twoStepModel, "reasoning", "medium")).toBe("high");
  });
});
