import { parseLimitParam } from "./request-value-utils";
import {
  buildRetrievalUnits,
  HttpError,
  type MemorySourceReference,
  type RetrievalIndex,
  type RetrievalIndexDocument,
  type RetrievalIndexHit,
  type RetrievalIndexQuery
} from "@org-brain/shared";
import type { Env } from "./types";
import { extractRetrievalUnitsV4 } from "./retrieval-v4-extraction-service";
import { retrievalProjectionQueue } from "./retrieval-rollout";

const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5" as const;
export const EMBEDDING_MODEL_V3 = "@cf/qwen/qwen3-embedding-0.6b" as const;
export const RERANKER_MODEL_V3 = "@cf/baai/bge-reranker-base" as const;
const BATCH_SIZE = 16;
const DELETE_BATCH_SIZE = 100;
const UPSERT_CONCURRENCY = 3;
const V4_REPAIR_LEASE_MS = 10 * 60_000;
const V4_PROJECTION_NEEDS_REPAIR = `(
  NOT EXISTS (SELECT 1 FROM memory_retrieval_units_v4 u
    WHERE u.tenant_id = m.tenant_id AND u.memory_id = m.id)
  OR EXISTS (SELECT 1 FROM memory_retrieval_units_v4 u
    WHERE u.tenant_id = m.tenant_id AND u.memory_id = m.id AND u.extraction_state = 'degraded')
)`;
const V4_REPAIR_ELIGIBLE = `COALESCE(m.lifecycle_state, 'active') = 'active' AND m.deleted_at IS NULL
  AND (${V4_PROJECTION_NEEDS_REPAIR}
    OR EXISTS (SELECT 1 FROM retrieval_projection_v4_vector_recovery r
      WHERE r.tenant_id = m.tenant_id AND r.memory_id = m.id)
  )`;

function extractEmbeddings(output: unknown): number[][] {
  if (!output || typeof output !== "object") {
    throw new Error("embedding provider returned an invalid response");
  }
  const data = (output as { data?: unknown }).data;
  if (
    !Array.isArray(data) ||
    data.length === 0 ||
    data.some(
      (vector) =>
        !Array.isArray(vector) ||
        vector.some((value) => typeof value !== "number" || !Number.isFinite(value))
    )
  ) {
    throw new Error("embedding provider returned no numeric vector");
  }
  return data as number[][];
}

export class CloudflareVectorRetrievalIndex implements RetrievalIndex {
  readonly kind = "semantic" as const;
  readonly provider: string = `cloudflare-workers-ai:${EMBEDDING_MODEL}+vectorize`;

  constructor(
    protected readonly ai: Ai,
    private readonly index: Vectorize,
    private readonly namespaceSuffix = ""
  ) {}

  protected namespace(tenantId: string): string {
    return `${tenantId}${this.namespaceSuffix}`;
  }

  async available(): Promise<boolean> {
    try {
      await this.index.describe();
      return true;
    } catch {
      return false;
    }
  }

  protected async embed(text: string): Promise<number[]> {
    return (await this.embedMany([text]))[0];
  }

  protected async embedMany(texts: string[]): Promise<number[][]> {
    const output = await this.ai.run(EMBEDDING_MODEL, {
      text: texts.map((text) => text.slice(0, 20_000)),
      pooling: "cls"
    });
    return extractEmbeddings(output);
  }

  async upsert(
    documents: RetrievalIndexDocument[],
    beforeWrite?: (ids: string[]) => Promise<void>
  ): Promise<void> {
    const batches: RetrievalIndexDocument[][] = [];
    for (let offset = 0; offset < documents.length; offset += BATCH_SIZE) {
      batches.push(documents.slice(offset, offset + BATCH_SIZE));
    }
    let nextBatch = 0;
    const worker = async () => {
      while (nextBatch < batches.length) {
        const batch = batches[nextBatch++];
        const values = await this.embedMany(batch.map((document) => document.text));
        const vectors = batch.map((document, index) => ({
          id: document.id,
          namespace: this.namespace(document.tenant_id),
          values: values[index],
          metadata: {
            tenant_id: document.tenant_id,
            project_id: document.project_id ?? "",
            memory_id: document.memory_id ?? document.id,
            unit_type: document.unit_type ?? "memory",
            speaker: document.speaker ?? "",
            updated_at: document.updated_at
          }
        }));
        await beforeWrite?.(vectors.map(({ id }) => id));
        await this.index.upsert(vectors);
      }
    };
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(UPSERT_CONCURRENCY, batches.length) }, () => worker())
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  async remove(_tenantId: string, ids: string[], beforeWrite?: (ids: string[]) => Promise<void>): Promise<void> {
    for (let offset = 0; offset < ids.length; offset += DELETE_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + DELETE_BATCH_SIZE);
      await beforeWrite?.(batch);
      await this.index.deleteByIds(batch);
    }
  }

  async query(input: RetrievalIndexQuery): Promise<RetrievalIndexHit[]> {
    const vector = await this.embed(input.query);
    const result = await this.index.query(vector, {
      topK: input.limit,
      namespace: this.namespace(input.tenant_id),
      returnMetadata: "indexed",
      filter: input.project_id ? { project_id: { $eq: input.project_id } } : undefined
    });
    return result.matches.map((match) => ({
      id: match.id,
      score: Math.max(0, Math.min(1, match.score))
    }));
  }

  async rebuild(documents: AsyncIterable<RetrievalIndexDocument>): Promise<void> {
    let batch: RetrievalIndexDocument[] = [];
    for await (const document of documents) {
      batch.push(document);
      if (batch.length >= BATCH_SIZE) {
        await this.upsert(batch);
        batch = [];
      }
    }
    if (batch.length > 0) await this.upsert(batch);
  }
}

export function getSemanticRetrievalIndex(env: Env): RetrievalIndex | null {
  if (!env.AI || !env.MEMORY_VECTOR_INDEX) return null;
  return new CloudflareVectorRetrievalIndex(env.AI, env.MEMORY_VECTOR_INDEX);
}

export function getV3SemanticRetrievalIndex(env: Env): RetrievalIndex | null {
  if (!env.AI || !env.MEMORY_VECTOR_INDEX_V3) return null;
  return new CloudflareVectorRetrievalIndexV3(env.AI, env.MEMORY_VECTOR_INDEX_V3);
}

export function getV4SemanticRetrievalIndex(env: Env): CloudflareVectorRetrievalIndexV3 | null {
  if (!env.AI || !env.MEMORY_VECTOR_INDEX_V3) return null;
  return new CloudflareVectorRetrievalIndexV3(
    env.AI,
    env.MEMORY_VECTOR_INDEX_V3,
    ":hybrid_v4"
  );
}

function generationNamespace(generationId: string) {
  return `:generation:${generationId.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 96)}`;
}

export function getGenerationSemanticRetrievalIndex(env: Env, generationId: string): RetrievalIndex | null {
  if (!env.AI || !env.MEMORY_VECTOR_INDEX_V3) return null;
  return new CloudflareVectorRetrievalIndexV3(
    env.AI,
    env.MEMORY_VECTOR_INDEX_V3,
    generationNamespace(generationId)
  );
}

export async function syncRetrievalGenerationUnitsToSemanticIndex(
  env: Env,
  tenantId: string,
  generationId: string,
  unitIds: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getGenerationSemanticRetrievalIndex(env, generationId);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(unitIds)].slice(0, 5_000);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const documents: RetrievalIndexDocument[] = [];
    for (let offset = 0; offset < uniqueIds.length; offset += 100) {
      const chunk = uniqueIds.slice(offset, offset + 100);
      const rows = (await env.OPEN_BRAIN_DB.prepare(
        `SELECT id, source_id, tenant_id, project_id, unit_type, text, created_at
         FROM retrieval_units
         WHERE generation_id = ? AND tenant_id = ? AND id IN (${chunk.map(() => "?").join(",")})`
      ).bind(generationId, tenantId, ...chunk).all<{
        id: string;
        source_id: string;
        tenant_id: string;
        project_id: string | null;
        unit_type: string;
        text: string;
        created_at: number;
      }>()).results;
      documents.push(...rows.map((row) => ({
        id: row.id,
        memory_id: row.source_id,
        tenant_id: row.tenant_id,
        project_id: row.project_id,
        unit_type: row.unit_type,
        speaker: null,
        text: row.text,
        entities: [],
        updated_at: row.created_at
      })));
    }
    await index.upsert(documents);
    return { available: true, provider: index.provider, indexed: documents.length };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "generation semantic index update failed"
    };
  }
}

export async function searchRetrievalGenerationSemanticIndex(
  env: Env,
  generationId: string,
  input: RetrievalIndexQuery
): Promise<{ hits: RetrievalIndexHit[]; provider: string } | null> {
  const index = getGenerationSemanticRetrievalIndex(env, generationId);
  if (!index || !(await index.available())) return null;
  return { hits: await index.query({ ...input, limit: Math.min(50, input.limit) }), provider: index.provider };
}

class CloudflareVectorRetrievalIndexV3 extends CloudflareVectorRetrievalIndex {
  readonly provider = `cloudflare-workers-ai:${EMBEDDING_MODEL_V3}+vectorize`;

  constructor(
    private readonly v3Ai: Ai,
    index: Vectorize,
    namespaceSuffix = ""
  ) {
    super(v3Ai, index, namespaceSuffix);
  }

  protected override async embed(text: string): Promise<number[]> {
    return (await this.embedMany([text]))[0];
  }

  protected override async embedMany(texts: string[]): Promise<number[][]> {
    const output = await this.v3Ai.run(EMBEDDING_MODEL_V3, {
      text: texts.map((text) => text.slice(0, 4_000))
    });
    return extractEmbeddings(output);
  }
}

export type RetrievalProjectionStatus = {
  available: boolean;
  provider: string | null;
  indexed: number;
  error?: string;
};

function parseEntities(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export async function syncMemoryIdsToSemanticIndex(
  env: Env,
  tenantId: string,
  ids: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getSemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(ids)].slice(0, 200);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const placeholders = uniqueIds.map(() => "?").join(",");
    const rows = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id, tenant_id, project_id, content, summary, entities_json, updated_at, created_at
       FROM memories
       WHERE tenant_id = ? AND id IN (${placeholders})
         AND (lifecycle_state IS NULL OR lifecycle_state != 'suppressed')`
    )
      .bind(tenantId, ...uniqueIds)
      .all<{
        id: string;
        tenant_id: string;
        project_id: string | null;
        content: string;
        summary: string | null;
        entities_json: string | null;
        updated_at: number | null;
        created_at: number;
      }>();
    const documents = rows.results.map((row) => ({
      id: row.id,
      tenant_id: row.tenant_id,
      project_id: row.project_id,
      text: `${row.summary ?? ""}\n${row.content}`.trim(),
      entities: parseEntities(row.entities_json),
      updated_at: row.updated_at ?? row.created_at
    }));
    await index.upsert(documents);
    return { available: true, provider: index.provider, indexed: documents.length };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "semantic index update failed"
    };
  }
}

export async function removeMemoryIdsFromSemanticIndex(
  env: Env,
  tenantId: string,
  ids: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getSemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    await index.remove(tenantId, ids);
    return { available: true, provider: index.provider, indexed: 0 };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "semantic index delete failed"
    };
  }
}

export async function rebuildSemanticIndex(
  env: Env,
  tenantId: string,
  projectId?: string | null
): Promise<RetrievalProjectionStatus> {
  const index = getSemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  let indexed = 0;
  try {
    async function* documents(): AsyncIterable<RetrievalIndexDocument> {
      let cursor = "";
      while (true) {
        const rows = await env.OPEN_BRAIN_DB.prepare(
          `SELECT id, tenant_id, project_id, content, summary, entities_json, updated_at, created_at
           FROM memories
           WHERE tenant_id = ? AND id > ?
             AND (? IS NULL OR project_id = ?)
             AND (lifecycle_state IS NULL OR lifecycle_state != 'suppressed')
           ORDER BY id
           LIMIT 200`
        )
          .bind(tenantId, cursor, projectId ?? null, projectId ?? null)
          .all<{
            id: string;
            tenant_id: string;
            project_id: string | null;
            content: string;
            summary: string | null;
            entities_json: string | null;
            updated_at: number | null;
            created_at: number;
          }>();
        if (rows.results.length === 0) return;
        for (const row of rows.results) {
          cursor = row.id;
          indexed += 1;
          yield {
            id: row.id,
            tenant_id: row.tenant_id,
            project_id: row.project_id,
            text: `${row.summary ?? ""}\n${row.content}`.trim(),
            entities: parseEntities(row.entities_json),
            updated_at: row.updated_at ?? row.created_at
          };
        }
      }
    }
    await index.rebuild(documents());
    return { available: true, provider: index.provider, indexed };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed,
      error: error instanceof Error ? error.message : "semantic index rebuild failed"
    };
  }
}

export async function searchSemanticIndex(
  env: Env,
  input: RetrievalIndexQuery
): Promise<{ hits: RetrievalIndexHit[]; provider: string } | null> {
  const index = getSemanticRetrievalIndex(env);
  if (!index || !(await index.available())) return null;
  return { hits: await index.query(input), provider: index.provider };
}

export async function syncMemoryIdsToV3SemanticIndex(
  env: Env,
  tenantId: string,
  memoryIds: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getV3SemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(memoryIds)].slice(0, 200);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const placeholders = uniqueIds.map(() => "?").join(",");
    const rows = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id, memory_id, tenant_id, project_id, unit_type, speaker, text, created_at
       FROM memory_retrieval_units
       WHERE tenant_id = ? AND memory_id IN (${placeholders})
       ORDER BY memory_id, id`
    )
      .bind(tenantId, ...uniqueIds)
      .all<{
        id: string;
        memory_id: string;
        tenant_id: string;
        project_id: string | null;
        unit_type: string;
        speaker: string | null;
        text: string;
        created_at: number;
      }>();
    const documents: RetrievalIndexDocument[] = rows.results.map((row) => ({
      id: row.id,
      memory_id: row.memory_id,
      tenant_id: row.tenant_id,
      project_id: row.project_id,
      unit_type: row.unit_type,
      speaker: row.speaker,
      text: row.text,
      entities: [],
      updated_at: row.created_at
    }));
    await index.upsert(documents);
    return { available: true, provider: index.provider, indexed: documents.length };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "hybrid_v3 semantic index update failed"
    };
  }
}

export async function searchV3SemanticIndex(
  env: Env,
  input: RetrievalIndexQuery
): Promise<{ hits: RetrievalIndexHit[]; provider: string } | null> {
  const index = getV3SemanticRetrievalIndex(env);
  if (!index || !(await index.available())) return null;
  return { hits: await index.query({ ...input, limit: Math.min(50, input.limit) }), provider: index.provider };
}

export async function syncMemoryIdsToV4SemanticIndex(
  env: Env,
  tenantId: string,
  memoryIds: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getV4SemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(memoryIds)].slice(0, 200);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const placeholders = uniqueIds.map(() => "?").join(",");
    const rows = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id, memory_id, tenant_id, project_id, unit_type, speaker, text, created_at
       FROM memory_retrieval_units_v4
       WHERE tenant_id = ? AND memory_id IN (${placeholders})
       ORDER BY memory_id, id`
    ).bind(tenantId, ...uniqueIds).all<{
      id: string;
      memory_id: string;
      tenant_id: string;
      project_id: string | null;
      unit_type: string;
      speaker: string | null;
      text: string;
      created_at: number;
    }>();
    const documents: RetrievalIndexDocument[] = rows.results.map((row) => ({
      id: row.id,
      memory_id: row.memory_id,
      tenant_id: row.tenant_id,
      project_id: row.project_id,
      unit_type: row.unit_type,
      speaker: row.speaker,
      text: row.text,
      entities: [],
      updated_at: row.created_at
    }));
    await index.upsert(documents);
    return { available: true, provider: `${index.provider}:hybrid_v4`, indexed: documents.length };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "hybrid_v4 semantic index update failed"
    };
  }
}

export async function syncMemoryIdsToSemanticIndexes(
  env: Env,
  tenantId: string,
  memoryIds: string[]
): Promise<{
  retrieval_projection: RetrievalProjectionStatus;
  retrieval_projection_v3: RetrievalProjectionStatus;
  retrieval_projection_v4: RetrievalProjectionStatus;
}> {
  const retrieval_projection = await syncMemoryIdsToSemanticIndex(env, tenantId, memoryIds);
  const retrieval_projection_v3 = await syncMemoryIdsToV3SemanticIndex(env, tenantId, memoryIds);
  const retrieval_projection_v4 = await syncMemoryIdsToV4SemanticIndex(env, tenantId, memoryIds);
  return { retrieval_projection, retrieval_projection_v3, retrieval_projection_v4 };
}

export async function searchV4SemanticIndex(
  env: Env,
  input: RetrievalIndexQuery
): Promise<{ hits: RetrievalIndexHit[]; provider: string } | null> {
  const index = getV4SemanticRetrievalIndex(env);
  if (!index || !(await index.available())) return null;
  return {
    hits: await index.query({ ...input, limit: Math.min(50, input.limit) }),
    provider: `${index.provider}:hybrid_v4`
  };
}

export async function removeMemoryIdsFromV4SemanticIndex(
  env: Env,
  tenantId: string,
  memoryIds: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getV4SemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(memoryIds)].slice(0, 200);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const placeholders = uniqueIds.map(() => "?").join(",");
    const rows = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id FROM memory_retrieval_units_v4
       WHERE tenant_id = ? AND memory_id IN (${placeholders})`
    ).bind(tenantId, ...uniqueIds).all<{ id: string }>();
    await index.remove(tenantId, rows.results.map((row) => row.id));
    return { available: true, provider: `${index.provider}:hybrid_v4`, indexed: 0 };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "hybrid_v4 semantic index delete failed"
    };
  }
}

export async function removeMemoryIdsFromV3SemanticIndex(
  env: Env,
  tenantId: string,
  memoryIds: string[]
): Promise<RetrievalProjectionStatus> {
  const index = getV3SemanticRetrievalIndex(env);
  if (!index) return { available: false, provider: null, indexed: 0 };
  try {
    const uniqueIds = [...new Set(memoryIds)].slice(0, 200);
    if (uniqueIds.length === 0) return { available: true, provider: index.provider, indexed: 0 };
    const placeholders = uniqueIds.map(() => "?").join(",");
    const rows = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id FROM memory_retrieval_units
       WHERE tenant_id = ? AND memory_id IN (${placeholders})`
    )
      .bind(tenantId, ...uniqueIds)
      .all<{ id: string }>();
    await index.remove(tenantId, rows.results.map((row) => row.id));
    return { available: true, provider: index.provider, indexed: 0 };
  } catch (error) {
    return {
      available: true,
      provider: index.provider,
      indexed: 0,
      error: error instanceof Error ? error.message : "hybrid_v3 semantic index delete failed"
    };
  }
}

function normalizeRerankerScore(value: number): number {
  if (value >= 0 && value <= 1) return value;
  return 1 / (1 + Math.exp(-value));
}

export async function rerankV3MemoryCandidates(
  env: Env,
  query: string,
  candidates: Array<{ id: string; text: string }>
): Promise<{ scores: Map<string, number>; provider: string } | null> {
  if (!env.AI) return null;
  if (candidates.length === 0) {
    return {
      scores: new Map<string, number>(),
      provider: `cloudflare-workers-ai:${RERANKER_MODEL_V3}`
    };
  }
  const selected = candidates.slice(0, 20);
  const output = await env.AI.run(RERANKER_MODEL_V3, {
    query,
    contexts: selected.map((candidate) => ({ text: candidate.text.slice(0, 8_000) })),
    top_k: selected.length
  });
  const response = (output as unknown as { response?: unknown }).response;
  if (!Array.isArray(response)) throw new Error("reranker returned no response array");
  const scores = new Map<string, number>();
  for (const [position, item] of response.entries()) {
    if (!item || typeof item !== "object") continue;
    const row = item as { id?: number; index?: number; score?: number };
    const index = Number.isInteger(row.id) ? Number(row.id) : Number.isInteger(row.index) ? Number(row.index) : position;
    if (index < 0 || index >= selected.length || typeof row.score !== "number" || !Number.isFinite(row.score)) continue;
    scores.set(selected[index].id, normalizeRerankerScore(row.score));
  }
  if (scores.size === 0) throw new Error("reranker returned no numeric scores");
  return { scores, provider: `cloudflare-workers-ai:${RERANKER_MODEL_V3}` };
}

export async function backfillV3RetrievalUnits(
  env: Env,
  options: import("@org-brain/contracts").RetrievalBackfillOptions
) {
  const limit = parseLimitParam(options.limit, { field: "limit", min: 1, max: 50, fallback: 25 });
  const checkpoint = options.cursor === undefined || options.cursor === null
    ? await env.OPEN_BRAIN_DB.prepare(
        `SELECT cursor, processed_memories, projected_units
         FROM retrieval_projection_backfills
         WHERE tenant_id = ? AND project_id = ?`
      ).bind(options.tenantId, options.projectId ?? "").first<{
        cursor: string;
        processed_memories: number;
        projected_units: number;
      }>()
    : null;
  const cursor = options.cursor ?? checkpoint?.cursor ?? "";
  const rows = await env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, project_id, content, summary, source_refs_json,
            created_at, updated_at, valid_from, valid_until, content_hash
     FROM memories
     WHERE tenant_id = ? AND id > ?
       AND (? IS NULL OR project_id = ?)
       AND (lifecycle_state IS NULL OR lifecycle_state != 'suppressed')
     ORDER BY id
     LIMIT ?`
  )
    .bind(
      options.tenantId,
      cursor,
      options.projectId ?? null,
      options.projectId ?? null,
      limit
    )
    .all<{
      id: string;
      tenant_id: string;
      project_id: string | null;
      content: string;
      summary: string | null;
      source_refs_json: string | null;
      created_at: number;
      updated_at: number | null;
      valid_from: number | null;
      valid_until: number | null;
      content_hash: string;
    }>();
  const memoryIds = rows.results.map((row) => row.id);
  const index = getV3SemanticRetrievalIndex(env);
  if (index && memoryIds.length > 0) {
    const placeholders = memoryIds.map(() => "?").join(",");
    const previousUnits = await env.OPEN_BRAIN_DB.prepare(
      `SELECT id FROM memory_retrieval_units
       WHERE tenant_id = ? AND memory_id IN (${placeholders})`
    ).bind(options.tenantId, ...memoryIds).all<{ id: string }>();
    await index.remove(options.tenantId, previousUnits.results.map((unit) => unit.id));
  }
  let projectedUnits = 0;
  for (const row of rows.results) {
    let sourceReferences: MemorySourceReference[] = [];
    try {
      const parsed = JSON.parse(row.source_refs_json || "[]");
      if (Array.isArray(parsed)) sourceReferences = parsed as MemorySourceReference[];
    } catch {
      sourceReferences = [];
    }
    const units = await buildRetrievalUnits({
      id: row.id,
      tenant_id: row.tenant_id,
      project_id: row.project_id,
      content: row.content,
      summary: row.summary,
      created_at: row.created_at,
      updated_at: row.updated_at ?? row.created_at,
      valid_from: row.valid_from,
      valid_until: row.valid_until,
      source_references: sourceReferences
    });
    const statements: D1PreparedStatement[] = [
      env.OPEN_BRAIN_DB.prepare(
        "DELETE FROM memory_retrieval_units_fts WHERE tenant_id = ? AND memory_id = ?"
      ).bind(row.tenant_id, row.id),
      env.OPEN_BRAIN_DB.prepare(
        "DELETE FROM memory_retrieval_units WHERE tenant_id = ? AND memory_id = ?"
      ).bind(row.tenant_id, row.id)
    ];
    for (const unit of units) {
      statements.push(
        env.OPEN_BRAIN_DB.prepare(
          `INSERT INTO memory_retrieval_units(
            id, memory_id, tenant_id, project_id, unit_type, speaker, text,
            event_at, valid_from, valid_until, source_ref_json, source_span_start,
            source_span_end, content_hash, extractor, extractor_version,
            extraction_state, degraded_reason, created_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).bind(
          unit.id, unit.memory_id, unit.tenant_id, unit.project_id, unit.unit_type,
          unit.speaker, unit.text, unit.event_at, unit.valid_from, unit.valid_until,
          unit.source_ref_json, unit.source_span_start, unit.source_span_end,
          unit.content_hash, unit.extractor, unit.extractor_version,
          unit.extraction_state, unit.degraded_reason, unit.created_at
        ),
        env.OPEN_BRAIN_DB.prepare(
          "INSERT INTO memory_retrieval_units_fts(unit_id, memory_id, tenant_id, text) VALUES(?,?,?,?)"
        ).bind(unit.id, unit.memory_id, unit.tenant_id, unit.text)
      );
    }
    for (let offset = 0; offset < statements.length; offset += 50) {
      await env.OPEN_BRAIN_DB.batch(statements.slice(offset, offset + 50));
    }
    projectedUnits += units.length;
    const projectionQueue = retrievalProjectionQueue(env);
    if (projectionQueue) {
      await projectionQueue.send({
        version: 1,
        tenant_id: row.tenant_id,
        memory_id: row.id,
        content_hash: row.content_hash,
        requested_at: Date.now()
      }, { contentType: "json" });
    }
  }
  const vectorize = await syncMemoryIdsToV3SemanticIndex(env, options.tenantId, memoryIds);
  const nextCursor = rows.results.at(-1)?.id ?? cursor;
  const done = rows.results.length < limit;
  const totalProcessed = Number(checkpoint?.processed_memories ?? 0) + rows.results.length;
  const totalProjectedUnits = Number(checkpoint?.projected_units ?? 0) + projectedUnits;
  await env.OPEN_BRAIN_DB.prepare(
    `INSERT INTO retrieval_projection_backfills(
       tenant_id, project_id, cursor, processed_memories, projected_units, state, updated_at
     ) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, project_id) DO UPDATE SET
       cursor = excluded.cursor,
       processed_memories = excluded.processed_memories,
       projected_units = excluded.projected_units,
       state = excluded.state,
       updated_at = excluded.updated_at`
  ).bind(
    options.tenantId,
    options.projectId ?? "",
    nextCursor,
    totalProcessed,
    totalProjectedUnits,
    done ? "complete" : "running",
    Date.now()
  ).run();
  return {
    tenant_id: options.tenantId,
    project_id: options.projectId ?? null,
    processed_memories: rows.results.length,
    projected_units: projectedUnits,
    total_processed_memories: totalProcessed,
    total_projected_units: totalProjectedUnits,
    next_cursor: nextCursor || null,
    done,
    vectorize
  };
}

async function claimV4Repair(env: Env, tenantId: string, memoryId: string) {
  const leaseId = crypto.randomUUID();
  const now = Date.now();
  const lease = await env.OPEN_BRAIN_DB.prepare(
    `INSERT INTO retrieval_projection_v4_repair_leases(tenant_id, memory_id, lease_id, lease_expires_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(tenant_id, memory_id) DO UPDATE
       SET lease_id = excluded.lease_id, lease_expires_at = excluded.lease_expires_at
       WHERE retrieval_projection_v4_repair_leases.lease_expires_at <= ?
     RETURNING lease_id`
  ).bind(tenantId, memoryId, leaseId, now + V4_REPAIR_LEASE_MS, now).first();
  if (!lease) throw new HttpError(409, "retrieval_repair_in_progress", "Retrieval repair is already running for a memory in this batch");
  const refresh = async () => {
    const now = Date.now();
    const refreshed = await env.OPEN_BRAIN_DB.prepare(
      `UPDATE retrieval_projection_v4_repair_leases SET lease_expires_at = ?
       WHERE tenant_id = ? AND memory_id = ? AND lease_id = ? AND lease_expires_at > ?
       RETURNING lease_id`
    ).bind(now + V4_REPAIR_LEASE_MS, tenantId, memoryId, leaseId, now).first();
    if (!refreshed) throw new HttpError(409, "retrieval_repair_lease_expired", "Retrieval repair lease expired; retry this batch");
  };
  return {
    refresh,
    async write(statements: D1PreparedStatement[]) {
      const guard = env.OPEN_BRAIN_DB.prepare(
        `INSERT INTO retrieval_projection_v4_repair_guards(lease_id, ok)
         SELECT ?, EXISTS (
           SELECT 1 FROM retrieval_projection_v4_repair_leases
           WHERE tenant_id = ? AND memory_id = ? AND lease_id = ?
         )`
      ).bind(leaseId, tenantId, memoryId, leaseId);
      const clear = env.OPEN_BRAIN_DB.prepare(
        "DELETE FROM retrieval_projection_v4_repair_guards WHERE lease_id = ?"
      ).bind(leaseId);
      try {
        await env.OPEN_BRAIN_DB.batch([guard, ...statements, clear]);
      } catch (error) {
        await refresh();
        throw error;
      }
    },
    async release() {
      await env.OPEN_BRAIN_DB.prepare(
        "DELETE FROM retrieval_projection_v4_repair_leases WHERE tenant_id = ? AND memory_id = ? AND lease_id = ?"
      ).bind(tenantId, memoryId, leaseId).run();
    }
  };
}

type V4VectorRecoveryKind = "restore_current" | "remove_orphans";

async function reconcileV4RepairVectors(
  env: Env,
  index: CloudflareVectorRetrievalIndexV3,
  tenantId: string,
  memoryId: string,
  ids: string[],
  kind: V4VectorRecoveryKind,
  beforeWrite?: () => Promise<void>
) {
  // A remote operation may finish after a takeover. Reconcile only its
  // submitted IDs against the current projection.
  const readCurrent = () => env.OPEN_BRAIN_DB.prepare(
    `SELECT id, memory_id, tenant_id, project_id, unit_type, speaker, text, created_at AS updated_at
     FROM memory_retrieval_units_v4
     WHERE tenant_id = ? AND memory_id = ? AND id IN (SELECT value FROM json_each(?))`
  ).bind(tenantId, memoryId, JSON.stringify(ids)).all<Omit<RetrievalIndexDocument, "entities">>();
  let current = (await readCurrent()).results;
  if (kind === "restore_current") {
    await index.upsert(current.map((row) => ({ ...row, entities: [] })), beforeWrite);
  } else {
    const liveIds = new Set(current.map(({ id }) => id));
    await index.remove(tenantId, ids.filter((id) => !liveIds.has(id)), beforeWrite);
  }
  // A subsequent repair can publish while compensation is in flight.
  // Apply only membership changes until the touched IDs match D1 again.
  while (true) {
    const latest = (await readCurrent()).results;
    const previousIds = new Set(current.map(({ id }) => id));
    const latestIds = new Set(latest.map(({ id }) => id));
    const removed = [...previousIds].filter((id) => !latestIds.has(id));
    const added = latest.filter(({ id }) => !previousIds.has(id));
    if (removed.length === 0 && added.length === 0) break;
    await index.remove(tenantId, removed, beforeWrite);
    await index.upsert(added.map((row) => ({ ...row, entities: [] })), beforeWrite);
    current = latest;
  }
}

function clearV4VectorRecovery(env: Env, tenantId: string, memoryId: string, operationId: string) {
  return env.OPEN_BRAIN_DB.prepare(
    "DELETE FROM retrieval_projection_v4_vector_recovery WHERE tenant_id = ? AND memory_id = ? AND operation_id = ?"
  ).bind(tenantId, memoryId, operationId);
}

async function mutateV4RepairVectors(
  env: Env,
  index: CloudflareVectorRetrievalIndexV3,
  lease: Awaited<ReturnType<typeof claimV4Repair>>,
  tenantId: string,
  memoryId: string,
  mutation: { documents: RetrievalIndexDocument[] } | { staleIds: string[] }
) {
  const submitted = new Set<string>();
  const beforeWrite = async (ids: string[]) => {
    // Embedding can outlast ownership. Verify the lease immediately before
    // each remote mutation, including later batches of the same memory.
    await lease.refresh();
    for (const id of ids) submitted.add(id);
  };
  try {
    if ("staleIds" in mutation) await index.remove(tenantId, mutation.staleIds, beforeWrite);
    else await index.upsert(mutation.documents, beforeWrite);
    await lease.refresh();
  } catch (error) {
    if (submitted.size > 0) {
      const operationId = crypto.randomUUID();
      const kind = "staleIds" in mutation ? "restore_current" : "remove_orphans";
      const ids = [...submitted];
      // Keep the work replayable even when all current D1 units are ready.
      await env.OPEN_BRAIN_DB.prepare(
        `INSERT INTO retrieval_projection_v4_vector_recovery(tenant_id, memory_id, operation_id, kind, unit_id)
         SELECT ?, ?, ?, ?, value FROM json_each(?)`
      ).bind(tenantId, memoryId, operationId, kind, JSON.stringify(ids)).run();
      await reconcileV4RepairVectors(env, index, tenantId, memoryId, ids, kind);
      await clearV4VectorRecovery(env, tenantId, memoryId, operationId).run();
    }
    throw error;
  }
}

async function resumeV4VectorRecovery(
  env: Env,
  index: CloudflareVectorRetrievalIndexV3 | null,
  lease: Awaited<ReturnType<typeof claimV4Repair>>,
  tenantId: string,
  memoryId: string
) {
  const pending = await env.OPEN_BRAIN_DB.prepare(
    `SELECT operation_id, kind, json_group_array(unit_id) AS unit_ids
     FROM retrieval_projection_v4_vector_recovery WHERE tenant_id = ? AND memory_id = ?
     GROUP BY operation_id, kind ORDER BY operation_id`
  ).bind(tenantId, memoryId).all<{ operation_id: string; kind: V4VectorRecoveryKind; unit_ids: string }>();
  if (pending.results.length === 0) return;
  if (!index) throw new HttpError(503, "retrieval_vector_index_unavailable", "Vectorize is required to resume this repair");
  for (const operation of pending.results) {
    await reconcileV4RepairVectors(env, index, tenantId, memoryId, JSON.parse(operation.unit_ids), operation.kind, lease.refresh);
    await lease.write([clearV4VectorRecovery(env, tenantId, memoryId, operation.operation_id)]);
  }
}

export async function backfillV4RetrievalUnits(
  env: Env,
  options: import("@org-brain/contracts").RetrievalBackfillOptions
) {
  const limit = parseLimitParam(options.limit, { field: "limit", min: 1, max: 50, fallback: 25 });
  const checkpoint = !options.repairOnly && options.cursor == null
    ? await env.OPEN_BRAIN_DB.prepare(
        `SELECT cursor, processed_memories, projected_units
         FROM retrieval_projection_v4_backfills
         WHERE tenant_id = ? AND project_id = ?`
      ).bind(options.tenantId, options.projectId ?? "").first<{
        cursor: string;
        processed_memories: number;
        projected_units: number;
      }>()
    : null;
  const cursor = options.cursor ?? checkpoint?.cursor ?? "";
  const rows = await env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, project_id, content, summary, source_refs_json,
            created_at, updated_at, valid_from, valid_until, content_hash, current_version
     FROM memories AS m
     WHERE tenant_id = ? AND id > ?
       AND (? IS NULL OR project_id = ?)
       AND (lifecycle_state IS NULL OR lifecycle_state != 'suppressed')
       ${options.repairOnly ? `AND ${V4_REPAIR_ELIGIBLE}` : ""}
     ORDER BY id
     LIMIT ?`
  ).bind(
    options.tenantId,
    cursor,
    options.projectId ?? null,
    options.projectId ?? null,
    limit
  ).all<{
    id: string;
    tenant_id: string;
    project_id: string | null;
    content: string;
    summary: string | null;
    source_refs_json: string | null;
    created_at: number;
    updated_at: number | null;
    valid_from: number | null;
    valid_until: number | null;
    content_hash: string;
    current_version: number;
  }>();
  let projectedUnits = 0;
  const unitHashes: string[] = [];
  const repairIndex = options.repairOnly ? getV4SemanticRetrievalIndex(env) : null;
  const pendingIndexReason = "semantic_index_pending";
  for (const row of rows.results) {
    const lease = options.repairOnly ? await claimV4Repair(env, row.tenant_id, row.id) : null;
    try {
      if (lease) {
        const current = await env.OPEN_BRAIN_DB.prepare(
          `SELECT project_id, current_version, content_hash, ${V4_PROJECTION_NEEDS_REPAIR} AS needs_projection
           FROM memories m WHERE m.tenant_id = ? AND m.id = ? AND ${V4_REPAIR_ELIGIBLE}`
        ).bind(row.tenant_id, row.id).first<Pick<typeof row, "project_id" | "current_version" | "content_hash"> & { needs_projection: number }>();
        // A prior request may have completed the repair since this batch selected its rows.
        if (!current) continue;
        if (current.project_id !== row.project_id || current.current_version !== row.current_version ||
            current.content_hash !== row.content_hash) {
          throw new HttpError(409, "retrieval_repair_source_changed", "The memory changed; retry this batch");
        }
        await resumeV4VectorRecovery(env, repairIndex, lease, row.tenant_id, row.id);
        if (!current.needs_projection) continue;
      }
      let sourceReferences: MemorySourceReference[] = [];
      try {
        const parsed = JSON.parse(row.source_refs_json || "[]");
        if (Array.isArray(parsed)) sourceReferences = parsed as MemorySourceReference[];
      } catch {
        sourceReferences = [];
      }
      const units = await extractRetrievalUnitsV4(env, {
        id: row.id,
        current_version: row.current_version,
        tenant_id: row.tenant_id,
        project_id: row.project_id,
        content: row.content,
        summary: row.summary,
        created_at: row.created_at,
        updated_at: row.updated_at ?? row.created_at,
        valid_from: row.valid_from,
        valid_until: row.valid_until,
        source_references: sourceReferences
      });
      await lease?.refresh();
      const statements: D1PreparedStatement[] = [
        env.OPEN_BRAIN_DB.prepare(
          "DELETE FROM memory_retrieval_units_v4_fts WHERE tenant_id = ? AND memory_id = ?"
        ).bind(row.tenant_id, row.id),
        env.OPEN_BRAIN_DB.prepare(
          "DELETE FROM memory_retrieval_units_v4 WHERE tenant_id = ? AND memory_id = ?"
        ).bind(row.tenant_id, row.id)
      ];
      for (const unit of units) {
        unitHashes.push(unit.content_hash);
        const pendingIndex = repairIndex && unit.extraction_state === "ready";
        statements.push(
          env.OPEN_BRAIN_DB.prepare(
            `INSERT INTO memory_retrieval_units_v4(
              id, memory_id, tenant_id, project_id, unit_type, speaker, text,
              event_at, valid_from, valid_until, source_ref_json, source_span_start,
              source_span_end, content_hash, metadata_json, segment_id, extractor,
              extractor_version, extraction_state, degraded_reason, created_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
          ).bind(
            unit.id, unit.memory_id, unit.tenant_id, unit.project_id, unit.unit_type,
            unit.speaker, unit.text, unit.event_at, unit.valid_from, unit.valid_until,
            unit.source_ref_json, unit.source_span_start, unit.source_span_end,
            unit.content_hash, unit.metadata_json, unit.segment_id, unit.extractor,
            unit.extractor_version, pendingIndex ? "degraded" : unit.extraction_state,
            pendingIndex ? pendingIndexReason : unit.degraded_reason, unit.created_at
          ),
          env.OPEN_BRAIN_DB.prepare(
            "INSERT INTO memory_retrieval_units_v4_fts(unit_id, memory_id, tenant_id, text) VALUES(?,?,?,?)"
          ).bind(unit.id, unit.memory_id, unit.tenant_id, unit.text)
        );
      }
      if (lease) {
        if (repairIndex) {
          const previous = await env.OPEN_BRAIN_DB.prepare(
            "SELECT id FROM memory_retrieval_units_v4 WHERE tenant_id = ? AND memory_id = ?"
          ).bind(row.tenant_id, row.id).all<{ id: string }>();
          const newIds = new Set(units.map(({ id }) => id));
          await mutateV4RepairVectors(env, repairIndex, lease, row.tenant_id, row.id, {
            staleIds: previous.results.map(({ id }) => id).filter((id) => !newIds.has(id))
          });
        }
        // Persist the new IDs before any vector upsert. A failed upsert leaves the
        // memory eligible for repair and supplies the IDs to clean up on retry.
        await lease.refresh();
        await lease.write(statements);
        if (repairIndex) {
          await mutateV4RepairVectors(env, repairIndex, lease, row.tenant_id, row.id, {
            documents: units.map((unit) => ({ ...unit, entities: [], updated_at: unit.created_at }))
          });
          const readyIds = units.filter((unit) => unit.extraction_state === "ready").map(({ id }) => id);
          if (readyIds.length > 0) {
            await lease.write([env.OPEN_BRAIN_DB.prepare(
              `UPDATE memory_retrieval_units_v4
               SET extraction_state = 'ready', degraded_reason = NULL
               WHERE tenant_id = ? AND memory_id = ? AND degraded_reason = ?
                 AND id IN (SELECT value FROM json_each(?))`
            ).bind(row.tenant_id, row.id, pendingIndexReason, JSON.stringify(readyIds))]);
          }
        }
      } else {
        for (let offset = 0; offset < statements.length; offset += 50) {
          await env.OPEN_BRAIN_DB.batch(statements.slice(offset, offset + 50));
        }
      }
      projectedUnits += units.length;
    } finally {
      await lease?.release();
    }
  }
  const nextCursor = rows.results.at(-1)?.id ?? cursor;
  const done = rows.results.length < limit;
  const totalProcessed = Number(checkpoint?.processed_memories ?? 0) + rows.results.length;
  const totalProjectedUnits = Number(checkpoint?.projected_units ?? 0) + projectedUnits;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(unitHashes.sort().join("\0"))
  ).then((value) =>
    [...new Uint8Array(value)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
  );
  const vectorize = options.repairOnly ? {
    available: Boolean(repairIndex), provider: repairIndex ? `${repairIndex.provider}:hybrid_v4` : null,
    indexed: repairIndex ? projectedUnits : 0
  } : await syncMemoryIdsToV4SemanticIndex(
    env,
    options.tenantId,
    rows.results.map((row) => row.id)
  );
  if (!options.repairOnly) await env.OPEN_BRAIN_DB.prepare(
    `INSERT INTO retrieval_projection_v4_backfills(
       tenant_id, project_id, cursor, processed_memories, projected_units,
       unit_digest, state, updated_at
     ) VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id, project_id) DO UPDATE SET
       cursor = excluded.cursor,
       processed_memories = excluded.processed_memories,
       projected_units = excluded.projected_units,
       unit_digest = excluded.unit_digest,
       state = excluded.state,
       updated_at = excluded.updated_at`
  ).bind(
    options.tenantId,
    options.projectId ?? "",
    nextCursor,
    totalProcessed,
    totalProjectedUnits,
    digest,
    done ? "complete" : "running",
    Date.now()
  ).run();
  return {
    tenant_id: options.tenantId,
    project_id: options.projectId ?? null,
    processed_memories: rows.results.length,
    projected_units: projectedUnits,
    total_processed_memories: totalProcessed,
    total_projected_units: totalProjectedUnits,
    unit_digest: digest,
    next_cursor: nextCursor || null,
    done,
    vectorize
  };
}
