import { describe, expect, it } from "vitest";
import { deriveSemanticSyncBanner } from "../../src/renderer/src/pages/memory/SemanticMemoryStatus";

describe("deriveSemanticSyncBanner", () => {
  it("returns none when overview is absent or queue is empty and idle", () => {
    expect(deriveSemanticSyncBanner(null)).toBe("none");
    expect(deriveSemanticSyncBanner({ pendingCount: 0, inflightStatus: null })).toBe("none");
    expect(deriveSemanticSyncBanner({})).toBe("none");
  });

  it("returns backlog when pending items exist or an inflight batch is submitting/submitted/unknown", () => {
    expect(deriveSemanticSyncBanner({ pendingCount: 5, inflightStatus: null })).toBe("backlog");
    expect(deriveSemanticSyncBanner({ pendingCount: 0, inflightStatus: "submitted" })).toBe("backlog");
    expect(deriveSemanticSyncBanner({ pendingCount: 0, inflightStatus: "submitting" })).toBe("backlog");
    expect(deriveSemanticSyncBanner({ pendingCount: 0, inflightStatus: "unknown" })).toBe("backlog");
  });

  it("prioritizes failed banner when inflight failed regardless of pendingCount", () => {
    expect(deriveSemanticSyncBanner({ pendingCount: 0, inflightStatus: "failed" })).toBe("failed");
    expect(deriveSemanticSyncBanner({ pendingCount: 55, inflightStatus: "failed" })).toBe("failed");
  });
});
