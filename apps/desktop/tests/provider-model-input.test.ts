import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRemoteModels, mergeRemoteModels } from "../src/main/providers/catalogSync";

afterEach(() => {
  vi.unstubAllGlobals();
});

const answering = (data: unknown[]): ReturnType<typeof vi.fn> =>
  vi.fn(async () => new Response(JSON.stringify({ data }), { status: 200, headers: { "Content-Type": "application/json" } }));

describe("What a service says a model takes", () => {
  it("reads the shapes the known catalogs use, and only text and image", async () => {
    vi.stubGlobal(
      "fetch",
      answering([
        { id: "m1", architecture: { input_modalities: ["text", "image"] } },
        { id: "m2", input: ["text"] },
        { id: "m3", input: ["text", "audio", "video"] },
        { id: "m4", architecture: { input_modalities: [] } },
      ]),
    );
    const models = await fetchRemoteModels({ providerId: "custom", api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1" });
    expect(models.map((model) => [model.id, model.input])).toEqual([
      ["m1", ["text", "image"]],
      ["m2", ["text"]],
      ["m3", ["text"]],
      ["m4", undefined],
    ]);
  });

  it("keeps what the person said while a sync still says nothing, and goes by the service once it does", () => {
    const stored = [{ id: "m1", name: "m1", input: ["text", "image"] as const }];
    expect(mergeRemoteModels(stored, [], [{ id: "m1", name: "m1" }])[0]?.input).toEqual(["text", "image"]);
    expect(mergeRemoteModels(stored, [], [{ id: "m1", name: "m1", input: ["text"] }])[0]?.input).toEqual(["text"]);
  });
});
