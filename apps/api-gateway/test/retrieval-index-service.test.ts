import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { memoryD1Fixture } from "./fixtures/memory-d1";
import { sha256 } from "@org-brain/shared";
import {
  CloudflareVectorRetrievalIndex,
  EMBEDDING_MODEL_V3,
  RERANKER_MODEL_V3,
  getGenerationSemanticRetrievalIndex,
  rerankV3MemoryCandidates,
  syncMemoryIdsToSemanticIndexes
} from "../src/retrieval-index-service";

describe("targeted v4 repair over the operations API", () => {
  it.each([
    "none", "d1", "vectorize", "overlap", "expired lease", "expires during embedding",
    "expires during upsert", "expires during delete", "expires during D1 commit",
    "expires during delete recovery failure", "expires during upsert recovery failure",
    "expires during delete and projection changes during recovery failure",
    "expires during delete and a delayed recovery clear"
  ])(
    "repairs only eligible memories and preserves the checkpoint (transient failure: %s)", async (failure) => {
    const { env, sql } = memoryD1Fixture();
    let attempts = 0;
    let vectorWrites = 0;
    let embeddings = 0;
    const expiresDuringDelete = failure.startsWith("expires during delete");
    const expiresDuringUpsert = failure.startsWith("expires during upsert");
    const recoveryFails = failure.endsWith("recovery failure");
    const projectionChangesDuringRecovery = failure.includes("projection changes");
    const delayedRecoveryClear = failure.includes("delayed recovery clear");
    let failReconciliation = false;
    let releaseRestore!: () => void;
    let recordRestoreStarted!: () => void;
    const restoredLater = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const restoreStarted = new Promise<void>((resolve) => { recordRestoreStarted = resolve; });
    let releaseClear!: () => void;
    let recordClearStarted!: () => void;
    const clearLater = new Promise<void>((resolve) => { releaseClear = resolve; });
    const clearStarted = new Promise<void>((resolve) => { recordClearStarted = resolve; });
    const unchangedText = "Rollback requires a checksum.";
    const previousUnitId = `rv4_${(await sha256(["a-unprojected", "atomic", "0", unchangedText].join("\0"))).slice(0, 27)}`;
    let fail = failure === "d1" || failure === "vectorize";
    let unblockVectorize!: () => void;
    let vectorizeStarted!: () => void;
    const blocked = new Promise<void>((resolve) => { unblockVectorize = resolve; });
    const started = new Promise<void>((resolve) => { vectorizeStarted = resolve; });
    const run = vi.fn(async (model: string, input: { text?: string[] }) => {
      if (model === EMBEDDING_MODEL_V3) {
        embeddings += 1;
        if (failure === "expires during embedding" && embeddings === 1) {
          vectorizeStarted();
          await blocked;
        }
        return { data: input.text?.map(() => [0.1, 0.2, 0.3]) };
      }
      attempts += 1;
      const keepPrevious = expiresDuringDelete
        ? attempts === 2 || (attempts !== 1 && !projectionChangesDuringRecovery && !delayedRecoveryClear)
        : attempts === 1;
      return { response: { synopsis: "A checksum is required.", units: [{
        text: keepPrevious ? unchangedText : "Check the checksum before rollback.", unit_type: "atomic"
      }] } };
    });
    const vectors = new Set(["old-degraded", "still-ready"]);
    const upsert = vi.fn(async (documents: Array<{ id: string }>) => {
      vectorWrites += 1;
      if ((failure === "overlap" || expiresDuringUpsert) && vectorWrites === 1) {
        vectorizeStarted();
        await blocked;
      }
      if ((projectionChangesDuringRecovery && vectorWrites === 2) || (delayedRecoveryClear && vectorWrites === 3)) {
        recordRestoreStarted();
        await restoredLater;
      }
      if (expiresDuringDelete && !projectionChangesDuringRecovery && failReconciliation) {
        failReconciliation = false;
        throw new Error("simulated one-time failure restoring a current vector");
      }
      for (const { id } of documents) vectors.add(id);
      if (failure === "vectorize" && fail) {
        fail = false;
        throw new Error("simulated Vectorize response loss");
      }
      return { mutationId: "test-upsert" };
    });
    const deleteByIds = vi.fn(async (ids: string[]) => {
      if (expiresDuringDelete && ids.includes(previousUnitId)) {
        vectorizeStarted();
        await blocked;
      }
      if ((expiresDuringUpsert || projectionChangesDuringRecovery) && failReconciliation) {
        failReconciliation = false;
        throw new Error("simulated one-time failure removing an orphan vector");
      }
      for (const id of ids) vectors.delete(id);
      return { mutationId: "test-delete" };
    });
    const batchStatements = env.OPEN_BRAIN_DB.batch.bind(env.OPEN_BRAIN_DB);
    const database = env.OPEN_BRAIN_DB;
    if (delayedRecoveryClear) {
      const prepare = database.prepare.bind(database);
      database.prepare = (query) => {
        const statement = prepare(query);
        if (query.startsWith("DELETE FROM retrieval_projection_v4_vector_recovery")) {
          const run = statement.run.bind(statement);
          Object.assign(statement, { run: async () => {
            recordClearStarted();
            await clearLater;
            return run();
          } });
        }
        return statement;
      };
    }
    let projectionBatches = 0;
    database.batch = async (statements) => {
      if ((statements as Array<{ _query?: string }>).some(({ _query }) => _query?.includes("INSERT INTO memory_retrieval_units_v4("))) {
        projectionBatches += 1;
        if (failure === "d1" && fail) {
          fail = false;
          throw new Error("simulated D1 batch failure");
        }
        if (failure === "expires during D1 commit" && projectionBatches === 1) {
          vectorizeStarted();
          await blocked;
        }
      }
      return batchStatements(statements);
    };
    Object.assign(env, {
      API_TENANT_POLICY_JSON: JSON.stringify({ keys: [{ key: "fixture-key", principal: "user:admin", tenants: ["default"], role: "tenant_admin" }] }),
      API_RATE_LIMITER: { async limit() { return { success: true }; } },
      AI: { run }, MEMORY_VECTOR_INDEX_V3: { upsert, deleteByIds }
    });
    const http = (path: string, body?: object) => worker.fetch(new Request(`https://fixture.test${path}`, {
      method: body ? "POST" : "GET",
      headers: { "x-api-key": "fixture-key", "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {})
    }), env, { waitUntil() {} } as unknown as ExecutionContext);
    const now = Date.now.bind(Date);
    let timeShift = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + timeShift);
    try {
      for (const [id, project, state, deleted] of [
        ["a-unprojected", "repair", "active", null], ["b-degraded", "repair", "active", null],
        ["c-ready", "repair", "active", null], ["d-other", "other", "active", null],
        ["e-suppressed", "repair", "suppressed", null], ["f-deleted", "repair", "active", 3]
      ]) {
        sql.prepare(`INSERT INTO memories(id, tenant_id, project_id, content, source, created_at, lifecycle_state, deleted_at)
          VALUES(?, 'default', ?, 'Rollback requires a checksum.', 'test', 1, ?, ?)`).run(id, project, state, deleted);
      }
      for (const [id, memory, state] of [["old-degraded", "b-degraded", "degraded"], ["still-ready", "c-ready", "ready"]]) {
        sql.prepare(`INSERT INTO memory_retrieval_units_v4(id, memory_id, tenant_id, project_id, unit_type,
          text, content_hash, extractor, extractor_version, extraction_state, created_at)
          VALUES(?, ?, 'default', 'repair', 'atomic', 'Old projection', 'hash', 'test', '1', ?, 1)`).run(id, memory, state);
      }
      if (expiresDuringDelete) {
        sql.prepare(`INSERT INTO memory_retrieval_units_v4(id, memory_id, tenant_id, project_id, unit_type,
          text, content_hash, extractor, extractor_version, extraction_state, created_at)
          VALUES(?, 'a-unprojected', 'default', 'repair', 'atomic', ?, 'hash', 'test', '1', 'degraded', 1)`)
          .run(previousUnitId, unchangedText);
        vectors.add(previousUnitId);
      }
      sql.exec(`INSERT INTO retrieval_projection_v4_backfills(tenant_id, project_id, cursor, state, updated_at)
        VALUES('default', 'repair', 'old-checkpoint', 'complete', 1)`);
      const preflight = await http("/v1/ops/status?tenant_id=default");
      expect(preflight.status).toBe(200);
      expect(await preflight.json()).toMatchObject({ data: { retrieval: { v4_repair_backfill_supported: true } } });
      const endpoint = "/v1/retrieval-index/v4/backfill";
      const body = { tenant_id: "default", project_id: "repair", repair_only: true };
      if (failure === "d1" || failure === "vectorize") {
        const failed = await http(endpoint, { ...body, cursor: "", limit: 1 });
        expect(failed.status).toBe(500);
        const pending = sql.prepare("SELECT extraction_state, degraded_reason FROM memory_retrieval_units_v4 WHERE memory_id = 'a-unprojected'").all();
        if (failure === "d1") expect(pending).toEqual([]);
        else expect(pending).toEqual([expect.objectContaining({ extraction_state: "degraded", degraded_reason: "semantic_index_pending" }),
          expect.objectContaining({ extraction_state: "degraded", degraded_reason: "semantic_index_pending" })]);
      }
      if (failure === "expired lease") {
        sql.prepare(`INSERT INTO retrieval_projection_v4_repair_leases
          (tenant_id, memory_id, lease_id, lease_expires_at) VALUES('default','a-unprojected','crashed',1)`).run();
      }
      const firstRequest = http(endpoint, { ...body, cursor: "", limit: 1 });
      let batch: Response;
      if (failure.startsWith("expires during")) {
        try {
          await started;
          const lease = sql.prepare("SELECT lease_expires_at FROM retrieval_projection_v4_repair_leases WHERE memory_id = 'a-unprojected'").get();
          timeShift = lease.lease_expires_at - now() + 1;
          batch = await http(endpoint, { ...body, cursor: "", limit: 1 });
          if (projectionChangesDuringRecovery) {
            unblockVectorize();
            await restoreStarted;
            // A later projection needs rebuilding while the old Vectorize
            // recovery is in flight. Publish a different set of unit IDs.
            sql.exec("UPDATE memory_retrieval_units_v4 SET extraction_state = 'degraded' WHERE memory_id = 'a-unprojected'");
            const replacement = await http(endpoint, { ...body, cursor: "", limit: 1 });
            expect(replacement.status).toBe(200);
            expect(sql.prepare("SELECT id FROM memory_retrieval_units_v4 WHERE id = ?").get(previousUnitId)).toBeUndefined();
          }
          if (delayedRecoveryClear) {
            unblockVectorize();
            await clearStarted;
            const replay = http(endpoint, { ...body, cursor: "", limit: 1 });
            await restoreStarted;
            const replayLease = sql.prepare("SELECT lease_expires_at FROM retrieval_projection_v4_repair_leases WHERE memory_id = 'a-unprojected'").get();
            timeShift = replayLease.lease_expires_at - now() + 1;
            sql.exec("UPDATE memory_retrieval_units_v4 SET extraction_state = 'degraded' WHERE memory_id = 'a-unprojected'");
            const replacement = await http(endpoint, { ...body, cursor: "", limit: 1 });
            expect(replacement.status).toBe(200);
            expect(sql.prepare("SELECT id FROM memory_retrieval_units_v4 WHERE id = ?").get(previousUnitId)).toBeUndefined();
            releaseRestore();
            expect((await replay).status).toBe(409);
            expect(sql.prepare("SELECT COUNT(*) AS n FROM retrieval_projection_v4_vector_recovery WHERE memory_id = 'a-unprojected'").get()?.n)
              .toBeGreaterThan(0);
          }
          failReconciliation = recoveryFails;
        } finally {
          unblockVectorize();
          releaseRestore();
          releaseClear();
          const expired = await firstRequest;
          expect(expired.status).toBe(recoveryFails ? 500 : 409);
          if (!recoveryFails) {
            expect(await expired.json()).toMatchObject({ error: { code: "retrieval_repair_lease_expired" } });
          }
        }
        if (recoveryFails || delayedRecoveryClear) {
          expect(sql.prepare("SELECT COUNT(*) AS n FROM memory_retrieval_units_v4 WHERE memory_id = 'a-unprojected' AND extraction_state != 'ready'").get()?.n)
            .toBe(0);
          expect(sql.prepare("SELECT COUNT(*) AS n FROM retrieval_projection_v4_vector_recovery WHERE memory_id = 'a-unprojected'").get()?.n)
            .toBeGreaterThan(0);
          const attemptsBeforeRecovery = attempts;
          const recovery = await http(endpoint, { ...body, cursor: "", limit: 1 });
          expect(await recovery.json()).toMatchObject({
            data: { next_cursor: "a-unprojected", processed_memories: 1, projected_units: 0 }
          });
          expect(attempts).toBe(attemptsBeforeRecovery);
        }
      } else if (failure === "overlap") {
        try {
          await started;
          const duplicate = await http(endpoint, { ...body, cursor: "", limit: 1 });
          expect(duplicate.status).toBe(409);
          expect(await duplicate.json()).toMatchObject({ error: { code: "retrieval_repair_in_progress" } });
        } finally {
          unblockVectorize();
          batch = await firstRequest;
        }
      } else {
        batch = await firstRequest;
      }
      const first = await batch.json();
      expect(batch.status, JSON.stringify(first)).toBe(200);
      expect(first).toMatchObject({ data: { processed_memories: 1, next_cursor: "a-unprojected", done: false } });
      const second = await http(endpoint, { ...body, cursor: "a-unprojected", limit: 2 });
      expect(await second.json()).toMatchObject({ data: { processed_memories: 1, next_cursor: "b-degraded", done: true } });
      const units = sql.prepare("SELECT id, memory_id, extractor, extraction_state FROM memory_retrieval_units_v4 ORDER BY memory_id").all();
      expect([...new Set(units.map((unit: { memory_id: string }) => unit.memory_id))])
        .toEqual(["a-unprojected", "b-degraded", "c-ready"]);
      expect(units.filter((unit: { id: string }) => unit.id !== "still-ready")
        .every((unit: { extractor: string; extraction_state: string }) =>
          unit.extractor === "workers-ai" && unit.extraction_state === "ready")).toBe(true);
      expect(sql.prepare("SELECT COUNT(*) AS n FROM memory_retrieval_units_v4_fts WHERE memory_id = 'b-degraded'").get()?.n)
        .toBeGreaterThan(0);
      if (failure === "expires during embedding") expect(upsert).toHaveBeenCalledTimes(2);
      expect(deleteByIds).toHaveBeenCalledWith(["old-degraded"]);
      expect([...vectors].sort()).toEqual(units.map((unit: { id: string }) => unit.id).sort());
      expect(sql.prepare("SELECT COUNT(*) AS n FROM retrieval_projection_v4_repair_leases").get()?.n).toBe(0);
      expect(sql.prepare("SELECT COUNT(*) AS n FROM retrieval_projection_v4_vector_recovery").get()?.n).toBe(0);
      expect(sql.prepare("SELECT cursor FROM retrieval_projection_v4_backfills WHERE project_id = 'repair'").get()?.cursor)
        .toBe("old-checkpoint");
    } finally {
      clock.mockRestore();
      sql.close();
    }
  });
});

describe("CloudflareVectorRetrievalIndex", () => {
  it("returns the legacy, V3, and V4 projection contracts together", async () => {
    const result = await syncMemoryIdsToSemanticIndexes({} as any, "tenant-a", ["memory-1"]);
    expect(result).toEqual({
      retrieval_projection: { available: false, provider: null, indexed: 0 },
      retrieval_projection_v3: { available: false, provider: null, indexed: 0 },
      retrieval_projection_v4: { available: false, provider: null, indexed: 0 }
    });
  });

  it("embeds and upserts documents in bounded high-throughput batches", async () => {
    const embeddingBatchSizes: number[] = [];
    const upsertBatchSizes: number[] = [];
    const ai = {
      async run(_model: string, input: { text: string[] }) {
        embeddingBatchSizes.push(input.text.length);
        return { data: input.text.map(() => [0.1, 0.2, 0.3]) };
      }
    };
    const vector = {
      async upsert(items: unknown[]) {
        upsertBatchSizes.push(items.length);
        return { mutationId: "mutation-batch" };
      }
    };
    const index = new CloudflareVectorRetrievalIndex(ai as any, vector as any);
    await index.upsert(Array.from({ length: 33 }, (_, itemIndex) => ({
      id: `memory-${itemIndex}`,
      tenant_id: "tenant-a",
      project_id: "project-a",
      text: `semantic memory ${itemIndex}`,
      entities: [],
      updated_at: itemIndex
    })));

    expect(embeddingBatchSizes.sort((left, right) => right - left)).toEqual([16, 16, 1]);
    expect(upsertBatchSizes.sort((left, right) => right - left)).toEqual([16, 16, 1]);
  });

  it("uses real embedding output and tenant namespaces for upsert and query", async () => {
    const embedded: unknown[] = [];
    const upserts: any[] = [];
    const deletes: string[][] = [];
    const queries: any[] = [];
    const ai = {
      async run(_model: string, input: unknown) {
        embedded.push(input);
        return { data: [[0.1, 0.2, 0.3]] };
      }
    };
    const vector = {
      async describe() {
        return { dimensions: 3 };
      },
      async upsert(items: unknown[]) {
        upserts.push(...items);
        return { mutationId: "mutation-1" };
      },
      async deleteByIds(ids: string[]) {
        deletes.push(ids);
        return { mutationId: "mutation-2" };
      },
      async query(values: number[], options: unknown) {
        queries.push({ values, options });
        return { matches: [{ id: "memory-1", score: 0.92 }], count: 1 };
      }
    };
    const index = new CloudflareVectorRetrievalIndex(ai as any, vector as any);

    await index.upsert([{
      id: "memory-1",
      tenant_id: "tenant-a",
      project_id: "project-a",
      text: "semantic memory",
      entities: [],
      updated_at: 123
    }]);
    const hits = await index.query({
      tenant_id: "tenant-a",
      project_id: "project-a",
      query: "related meaning",
      limit: 5
    });
    await index.remove("tenant-a", Array.from({ length: 205 }, (_, index) => `unit-${index}`));

    expect(embedded).toHaveLength(2);
    expect(upserts[0]).toMatchObject({
      id: "memory-1",
      namespace: "tenant-a",
      metadata: { tenant_id: "tenant-a", project_id: "project-a" }
    });
    expect(queries[0].options).toMatchObject({
      namespace: "tenant-a",
      filter: { project_id: { $eq: "project-a" } }
    });
    expect(deletes.map((ids) => ids.length)).toEqual([100, 100, 5]);
    expect(hits).toEqual([{ id: "memory-1", score: 0.92 }]);
  });

  it("reports a healthy reranker binding even when there are no candidates", async () => {
    const result = await rerankV3MemoryCandidates(
      { AI: { run: async () => { throw new Error("must not run"); } } } as any,
      "no matching memory",
      []
    );

    expect(result?.scores.size).toBe(0);
    expect(result?.provider).toBe(`cloudflare-workers-ai:${RERANKER_MODEL_V3}`);
  });

  it("isolates verified-learning vectors by generation and uses Qwen embeddings", async () => {
    const models: string[] = [];
    const upserts: any[] = [];
    const queries: any[] = [];
    const ai = {
      async run(model: string) {
        models.push(model);
        return { data: [[0.1, 0.2, 0.3]] };
      }
    };
    const vector = {
      async describe() { return { dimensions: 3 }; },
      async upsert(items: unknown[]) { upserts.push(...items); return { mutationId: "learning-upsert" }; },
      async query(_values: number[], options: unknown) {
        queries.push(options);
        return { matches: [{ id: "unit-learning-1", score: 0.97 }] };
      }
    };
    const index = getGenerationSemanticRetrievalIndex({
      AI: ai,
      MEMORY_VECTOR_INDEX_V3: vector
    } as any, "gen_verified_learning");
    expect(index).not.toBeNull();

    await index!.upsert([{
      id: "unit-learning-1",
      memory_id: "memory-learning-1",
      tenant_id: "tenant-a",
      project_id: "project-a",
      unit_type: "segment",
      text: "trigger conclusion rationale reuse outcome",
      entities: [],
      updated_at: 123
    }]);
    const hits = await index!.query({ tenant_id: "tenant-a", project_id: "project-a", query: "avoid this failure", limit: 5 });

    expect(models).toEqual([EMBEDDING_MODEL_V3, EMBEDDING_MODEL_V3]);
    expect(upserts[0]).toMatchObject({
      namespace: "tenant-a:generation:gen_verified_learning",
      metadata: { memory_id: "memory-learning-1", unit_type: "segment" }
    });
    expect(queries[0]).toMatchObject({ namespace: "tenant-a:generation:gen_verified_learning" });
    expect(hits).toEqual([{ id: "unit-learning-1", score: 0.97 }]);
  });
});
