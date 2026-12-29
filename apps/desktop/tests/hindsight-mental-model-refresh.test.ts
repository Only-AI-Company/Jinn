import { describe, expect, it } from "vitest";
import {
  createHindsightClient,
  type FetchLike,
  type HindsightMentalModel,
} from "../../../packages/pi-ext-hindsight/src/client";

/**
 * The mental-model refresh fan-out. Refreshes are independent 45s submits; the invariant is that a
 * bank of many models is refreshed in parallel behind a bounded socket count, and that one model's
 * refusal is collected with its reason instead of failing the batch.
 */

const REFRESH_CONCURRENCY = 40;

function modelsOf(count: number): HindsightMentalModel[] {
  return Array.from({ length: count }, (_, i) => ({ id: `mm-${i}`, name: `Model ${i}`, content: "" }));
}

function refreshRig(models: readonly HindsightMentalModel[], options: { readonly failFor?: ReadonlySet<string>; readonly refreshMs?: number } = {}) {
  const requests: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}`);
    if (method === "GET" && url.pathname.endsWith("/mental-models")) {
      return Response.json({ items: models, total: models.length });
    }
    if (method === "DELETE" && url.pathname.includes("/documents/")) {
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/refresh")) {
      const modelId = /\/mental-models\/([^/]+)\/refresh$/.exec(url.pathname)?.[1] ?? "";
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, options.refreshMs ?? 5));
      } finally {
        inFlight -= 1;
      }
      if (options.failFor?.has(modelId)) return Response.json({ detail: "busy" }, { status: 500 });
      return Response.json({ success: true });
    }
    return Response.json({});
  };
  return { client: createHindsightClient("https://hindsight.test", fetchImpl), maxInFlight: () => maxInFlight, requests };
}

describe("refreshMentalModelsAll", () => {
  it("collects each refused model with its reason and still refreshes the rest, in list order", async () => {
    const rig = refreshRig(modelsOf(5), { failFor: new Set(["mm-1", "mm-3"]) });

    const result = await rig.client.refreshMentalModelsAll("bank", modelsOf(5));

    expect(result.refreshed).toEqual(["mm-0", "mm-2", "mm-4"]);
    expect(result.failures.map((failure) => failure.model.id)).toEqual(["mm-1", "mm-3"]);
    for (const failure of result.failures) {
      expect(failure.message).toContain("Hindsight HTTP 500");
    }
  });

  it("keeps the fan-out at the concurrency cap, and actually runs models in parallel", async () => {
    const rig = refreshRig(modelsOf(REFRESH_CONCURRENCY * 2), { refreshMs: 10 });

    const result = await rig.client.refreshMentalModelsAll("bank", modelsOf(REFRESH_CONCURRENCY * 2));

    expect(result.failures).toEqual([]);
    expect(result.refreshed).toHaveLength(REFRESH_CONCURRENCY * 2);
    expect(rig.maxInFlight()).toBe(REFRESH_CONCURRENCY);
  });

  it("resolves without opening any refresh when the list is empty", async () => {
    const rig = refreshRig([]);

    const result = await rig.client.refreshMentalModelsAll("bank", []);

    expect(result.refreshed).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(rig.maxInFlight()).toBe(0);
  });
});

describe("deleteDocumentAndRefresh cascade", () => {
  it("reports each refused refresh per model and stays incomplete, without losing the deletion", async () => {
    const rig = refreshRig(modelsOf(3), { failFor: new Set(["mm-2"]) });

    const result = await rig.client.deleteDocumentAndRefresh("bank", "doc-1");

    expect(result.deleted).toBe(true);
    expect(result.refreshedMentalModels).toEqual(["mm-0", "mm-1"]);
    expect(result.refreshErrors).toHaveLength(1);
    expect(result.refreshErrors[0]).toContain("mm-2");
    expect(result.complete).toBe(false);
  });
});
