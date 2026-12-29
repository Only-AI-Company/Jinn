import { describe, expect, it, vi } from "vitest";
import { createPartnerId } from "@/pages/partners/partnerIdentity";

describe("partner identity", () => {
  it("creates a prefixed UUID independent of display names", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    vi.stubGlobal("crypto", { randomUUID: () => uuid });
    expect(createPartnerId()).toBe(`partner-${uuid}`);
    vi.unstubAllGlobals();
  });

  it("creates unique IDs for separate partners", () => {
    const ids = Array.from({ length: 20 }, () => createPartnerId());
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^partner-[0-9a-f-]{36}$/.test(id))).toBe(true);
  });
});
