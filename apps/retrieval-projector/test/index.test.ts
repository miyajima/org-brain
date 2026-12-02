import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";

const atom = {
  type: "preference", text: "The team prefers tea.", subject: "team", predicate: "prefers",
  object: "tea", polarity: "positive", domain: "preference"
};
const payload = { synopsis: "Tea is preferred.", atoms: [atom] };
const row = {
  id: "memory", tenant_id: "tenant", project_id: "project", content: atom.text, summary: null,
  source_refs_json: "[]", created_at: 123, updated_at: 123, valid_from: null, valid_until: null,
  content_hash: "hash", current_version: 1, lifecycle_state: "active"
};

async function deliver(response: unknown, options: { embeddingFails?: boolean } = {}) {
  const run = vi.fn(async (model: string, input: { text?: string[] }) => {
    if (model.includes("embedding")) {
      if (options.embeddingFails) throw new Error("embedding unavailable");
      return { data: input.text?.map(() => [1]) };
    }
    if (response instanceof Error) throw response;
    return response;
  });
  const batch = vi.fn(async (_statements: unknown[]) => []);
  const upsert = vi.fn(async (_vectors: unknown[]) => ({}));
  const prepare = (sql: string) => ({
    bind: (...args: unknown[]) => ({
      sql, args, first: async () => row, all: async () => ({ results: [] })
    })
  });
  const ack = vi.fn();
  const retry = vi.fn();
  await worker.queue({ messages: [{ body: {
    tenant_id: row.tenant_id, memory_id: row.id, content_hash: row.content_hash
  }, ack, retry }] } as never, {
    OPEN_BRAIN_DB: { prepare, batch }, MEMORY_VECTOR_INDEX_V3: { upsert, deleteByIds: vi.fn() }, AI: { run }
  } as never);
  const statements = batch.mock.calls[0]?.[0] as Array<{ sql: string; args: unknown[] }> | undefined;
  return { statements, upsert, run, ack, retry };
}

describe("projector queue structured extraction", () => {
  it.each([
    { response: payload },
    { response: JSON.stringify(payload) },
    { response: "\x60\x60\x60json\n" + JSON.stringify(payload) + "\n\x60\x60\x60" },
    payload
  ])("writes ready D1, FTS and Vectorize projections (%#)", async (response) => {
    const result = await deliver(response);
    expect(result.run).toHaveBeenCalledWith("@cf/meta/llama-3.1-8b-instruct-fast", expect.any(Object));
    const statements = result.statements ?? [];
    expect(statements.find((statement) => statement.sql.includes("INSERT INTO memory_retrieval_units_v4(")
      && statement.args[6] === atom.text)?.args.slice(16, 20))
      .toEqual(["workers-ai", "@cf/meta/llama-3.1-8b-instruct-fast", "ready", null]);
    expect(statements).toContainEqual(expect.objectContaining({
      sql: expect.stringContaining("INSERT INTO memory_retrieval_units_v4_fts"),
      args: [expect.any(String), row.id, row.tenant_id, atom.text]
    }));
    expect(result.upsert).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({
      namespace: "tenant:hybrid_v4", metadata: expect.objectContaining({ unit_type: "profile" })
    })]));
    expect(result.ack).toHaveBeenCalledOnce();
    expect(result.retry).not.toHaveBeenCalled();
  });

  it.each([{ response: "invalid JSON" }, new Error("sensitive provider details")])(
    "uses deterministic degraded projection if Workers AI fails (%#)", async (response) => {
      const result = await deliver(response);
      expect(result.run).toHaveBeenCalledWith("@cf/meta/llama-3.1-8b-instruct-fast", expect.any(Object));
      const v4 = result.statements?.find((statement) => statement.sql.includes("INSERT INTO memory_retrieval_units_v4("));
      expect(v4?.args[18]).toBe("degraded");
      expect(v4?.args[19]).toEqual(expect.any(String));
      expect(JSON.stringify(v4)).not.toContain("sensitive provider details");
      expect(result.ack).toHaveBeenCalledOnce();
    }
  );

  it("retries infrastructure failures", async () => {
    const result = await deliver(payload, { embeddingFails: true });
    expect(result.retry).toHaveBeenCalledOnce();
    expect(result.ack).not.toHaveBeenCalled();
  });
});
