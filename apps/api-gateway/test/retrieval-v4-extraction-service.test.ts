import { afterEach, describe, expect, it, vi } from "vitest";
import { extractRetrievalUnitsV4, parseGeminiV4Units, RETRIEVAL_V4_GEMINI_MODEL } from "../src/retrieval-v4-extraction-service";
import type { Env } from "../src/types";

const unit = {
  text: "I now prefer tea.", speaker: "user", unit_type: "profile", subject: "user",
  predicate: "prefers", object: "tea", polarity: "positive", domain: "preference", normalized_at: 123
};
const record = {
  id: "memory", tenant_id: "tenant", project_id: "project", content: unit.text, summary: null,
  created_at: 123, updated_at: 123, valid_from: null, valid_until: null, source_references: []
};
const payload = { synopsis: "Tea preference", units: [unit] };

describe("retrieval v4 structured extraction", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to Gemini Flash-Lite and validates structured units", () => {
    expect(RETRIEVAL_V4_GEMINI_MODEL).toBe("gemini-2.5-flash-lite");
    expect(parseGeminiV4Units(payload)).toEqual([expect.objectContaining({
      text: unit.text, unit_type: "profile", event_at: 123,
      metadata: expect.objectContaining({ subject: "user", object: "tea" })
    })]);
  });

  it.each([payload, JSON.stringify(payload), "\x60\x60\x60json\n" + JSON.stringify(payload) + "\n\x60\x60\x60"])(
    "falls back from Gemini to a ready Workers AI projection (%#)", async (response) => {
      const fetch = vi.fn(async (_url: string) => new Response(null, { status: 503 }));
      vi.stubGlobal("fetch", fetch);
      const run = vi.fn(async () => ({ response }));
      const units = await extractRetrievalUnitsV4({
        GEMINI_API_KEY: "test-key", RETRIEVAL_V4_EXTRACTOR_MODEL: " custom-gemini ",
        AI: { run }, WORKERS_AI_EXTRACTION_MODEL: " test-model "
      } as unknown as Env, record);
      expect(fetch.mock.calls[0]?.[0]).toContain("/custom-gemini:generateContent");
      expect(run).toHaveBeenCalledWith("test-model", expect.any(Object));
      expect(units).toEqual(expect.arrayContaining([expect.objectContaining({
        text: unit.text, unit_type: "profile", extraction_state: "ready",
        degraded_reason: null, extractor: "workers-ai", extractor_version: "test-model"
      })]));
    }
  );

  it("degrades when Workers AI yields invalid JSON", async () => {
    const run = vi.fn(async () => ({ response: "invalid JSON" }));
    const units = await extractRetrievalUnitsV4({ AI: { run } } as unknown as Env, record);
    expect(run).toHaveBeenCalled();
    expect(units.length).toBeGreaterThan(0);
    expect(units.every((item) => item.extraction_state === "degraded")).toBe(true);
  });

  it("keeps Gemini first when it produces valid units", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }]
    })));
    const run = vi.fn();
    const units = await extractRetrievalUnitsV4({ GEMINI_API_KEY: "test-key", AI: { run } } as unknown as Env, record);
    expect(run).not.toHaveBeenCalled();
    expect(units).toContainEqual(expect.objectContaining({ unit_type: "profile", extraction_state: "ready" }));
  });
});
