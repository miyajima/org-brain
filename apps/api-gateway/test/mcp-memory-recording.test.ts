import { searchTenantRetrievalUnitsV3, searchTenantRetrievalUnitsV4 } from "@org-brain/shared";
import { expect, it } from "vitest";
import { updateAccessPolicy } from "../src/access-policy-service";
import { getMemoryDetails, stableResultReadable } from "../src/memory-service";
import { handleOrgBrainMcpRequest } from "../src/mcp";
import type { McpAuthResult } from "../src/mcp-security";
import type { Env } from "../src/types";
import { memoryD1Fixture } from "./fixtures/memory-d1";

function memoryToolCaller(env: Env, tenant: string) {
  return async (principal: string, recordingClient: string, name: string, args: object) => {
    const auth = {
      tenantId: tenant, allowedTenants: [tenant], principal, runtimeActor: principal,
      source: "oauth", defaultRole: "contributor", scopes: ["orgbrain:read", "orgbrain:write"],
      recordingClient
    } satisfies McpAuthResult;
    const response = await handleOrgBrainMcpRequest(new Request("https://fixture.example/mcp", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name, arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "untrusted-body-client", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {}
          }
        }
      })
    }), env, { waitUntil() {} } as unknown as ExecutionContext, auth);
    expect(response.status).toBe(200);
    const { result, error } = await response.json() as {
      result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown
    };
    expect(error).toBeUndefined();
    expect(result, JSON.stringify(result)).not.toHaveProperty("isError", true);
    return JSON.parse(result!.content[0].text);
  };
}

it("accepts 600 characters and rejects larger or non-string use_context fields", async () => {
  const { env, sql } = memoryD1Fixture();
  try {
    env.API_RATE_LIMITER = { async limit() { return { success: true }; } } as Env["API_RATE_LIMITER"];
    const fields = ["task", "target", "constraints", "conditions"];
    const validContext = Object.fromEntries(fields.map(field => [field, "x".repeat(600)]));
    const call = memoryToolCaller(env, "fixture");
    const search = (use_context: Record<string, unknown>) =>
      call("user:fixture", "Codex", "orgbrain_memories_search", { q: "Marigold", use_context });
    expect((await search(validContext)).results).toEqual([]);
    await Promise.all(fields.flatMap(field => [
      expect(search({ ...validContext, [field]: "x".repeat(601) }))
        .rejects.toThrow(new RegExp(`use_context[.]${field}.*600`, "u")),
      expect(search({ ...validContext, [field]: 42 }))
        .rejects.toThrow(new RegExp(`use_context[.]${field}.*expected string`, "iu"))
    ]));
  } finally {
    sql.close();
  }
});

it("returns the original recording account and client after sharing, until access is revoked", async () => {
  const { env, sql } = memoryD1Fixture();
  const tenant = "pilot";
  const project = "cross-client";
  const query = {
    project_id: project, q: "marigold", strict_project: true,
    use_context: { task: "Look up release instructions", target: "Marigold" }
  };
  const author = "user:alice";
  const collaborator = "user:bob";
  const call = memoryToolCaller(env, tenant);
  const propose = (client: string, key: string, source = "fixture", isPrivate = true) =>
    call(author, client, "orgbrain_memories_propose", {
      source, actor_id: collaborator, ...(isPrivate ? { visibility: "private" } : {}), item: {
        external_key: key, summary: `Marigold ${key}`, project_id: project,
        tags: ["curated-memory"],
        content: `Marigold ${key} reports use the suffix SILVER to identify this release.`
      }
    });
  const confirm = (token: string) => call(author, "Cursor", "orgbrain_memories_confirm", {
    confirmation_token: token, approved: true
  });
  const search = (principal: string, client = "Claude Code") =>
    call(principal, client, "orgbrain_memories_search", query);
  const retrieve = (principal: string, q = "marigold") =>
    call(principal, "Cursor", "orgbrain_memories_retrieve_context", { project_id: project, q });
  try {
    env.API_RATE_LIMITER = { async limit() { return { success: true }; } } as Env["API_RATE_LIMITER"];
    env.EVIDENCE_DISPOSITION_MODE = "shadow";
    for (const [id, name] of [[author, "Alice"], [collaborator, "Bob"]]) {
      sql.prepare("INSERT INTO user_profiles(tenant_id,principal,display_name,created_at,updated_at) VALUES(?,?,?,?,?)")
        .run(tenant, id, name, 1, 1);
      sql.prepare("INSERT INTO principal_role_assignments(id,tenant_id,project_id,principal,role,created_by_principal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, tenant, project, id, "contributor", id, 1, 1);
    }
    const target = await confirm((await propose("Codex", "target", "Gemini CLI")).confirmation_token);
    const privateMemory = await confirm((await propose("Cursor", "private")).confirmation_token);
    const setAccess = (id: string, shared: boolean) => updateAccessPolicy(env, {
      resource_type: "memory", resource_id: id, scope: shared ? "restricted" : "private",
      restricted_subjects: shared ? [{ subject_type: "principal", subject_id: collaborator }] : []
    }, { tenantId: tenant, actorPrincipal: author, isAdmin: false });
    const detail = (id: string) => getMemoryDetails(env, tenant, id, { actorPrincipal: collaborator });
    expect((await search(collaborator)).results).toEqual([]);
    expect((await detail(target.memory_id)).memory).toBeNull();
    expect((await search(author)).results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: target.memory_id, recorded_by: { name: "Alice", client: "Codex" } })
    ]));

    await setAccess(target.memory_id, true);
    expect((await search(collaborator)).results).toEqual([
      expect.objectContaining({ id: target.memory_id, recorded_by: { name: "Alice", client: "Codex" } })
    ]);
    const context = await retrieve(collaborator);
    expect(context.evidence_bundle.abstention_recommended).toBe(false);
    expect(context.evidence_bundle.evidence).toEqual([
      expect.objectContaining({
        memory_id: target.memory_id,
        title: "Marigold target",
        text: expect.stringMatching(/SILVER/u),
        recorded_by: { name: "Alice", client: "Codex" }
      })
    ]);
    expect(context.evidence_bundle.answer_guidance.instructions).toContain("recorded_by");
    const natural = await retrieve(collaborator, "What Marigold target should we use?");
    expect(natural.meta.task_query?.coverage).toBe("covered");
    expect(natural.evidence_bundle.evidence[0]?.text).toContain("SILVER");
    expect((await retrieve(collaborator, "marigold 比較")).evidence_bundle.evidence).toEqual([]);
    const relation = await call(author, "Codex", "orgbrain_memory_relation_propose", {
      from_memory_id: target.memory_id, from_version: 1, to_memory_id: privateMemory.memory_id, to_version: 1,
      relation: "contradicts", evidence: [{ type: "file", ref: "docs/SPEC.md" }]
    });
    await call(author, "Codex", "orgbrain_memory_relation_review", { relation_id: relation.id, decision: "confirm" });
    const disputed = await retrieve(collaborator);
    expect(disputed.evidence_bundle.evidence).toEqual([]);
    expect(disputed.evidence_bundle.evidence_status).toBe("conflicted");
    await call(author, "Codex", "orgbrain_memory_relation_review", { relation_id: relation.id, decision: "resolve" });
    sql.prepare("UPDATE memories SET content=? WHERE id=?")
      .run("Marigold target export now uses GOLD.", target.memory_id);
    expect((await retrieve(collaborator)).evidence_bundle.evidence).toEqual([]);
    expect((await detail(target.memory_id)).memory?.recorded_by).toEqual({ name: "Alice", client: "Codex" });
    expect((await detail(privateMemory.memory_id)).memory).toBeNull();
    sql.prepare("UPDATE user_profiles SET display_name=? WHERE tenant_id=? AND principal=?")
      .run("fixture@example.invalid", tenant, author);
    expect((await detail(target.memory_id)).memory?.recorded_by).toEqual({ name: null, client: "Codex" });

    await setAccess(target.memory_id, false);
    expect((await detail(target.memory_id)).memory).toBeNull();
    expect((await search(collaborator)).results).toEqual([]);
    expect((await retrieve(collaborator)).evidence_bundle.evidence).toEqual([]);
    const legacyPolicy = sql.prepare("SELECT permissions_json FROM memories WHERE id=?")
      .get(target.memory_id) as { permissions_json: string };
    expect(stableResultReadable(legacyPolicy.permissions_json, collaborator)).toBe(false);
    expect(stableResultReadable(legacyPolicy.permissions_json, author)).toBe(true);

    const publicMemory = await confirm((await propose("Cursor", "shared-key", "fixture", false)).confirmation_token);
    const privateCollision = await call(author, "Codex", "orgbrain_memories_propose", {
      visibility: "private", item: {
        external_key: "shared-key", project_id: project, summary: "Secret marigold rule",
        tags: ["curated-memory"], content: "Marigold private exports use the PLATINUM suffix."
      }
    });
    const savedPrivate = await confirm(privateCollision.confirmation_token);
    expect(savedPrivate.memory_id).not.toBe(publicMemory.memory_id);
    expect((await search(collaborator)).results).toEqual([
      expect.objectContaining({ id: publicMemory.memory_id, recorded_by: { name: null, client: "Cursor" } })
    ]);
    expect((await detail(savedPrivate.memory_id)).memory).toBeNull();
    const privateKey = sql.prepare("SELECT external_key FROM memories WHERE id=?")
      .get(savedPrivate.memory_id) as { external_key: string };
    const overwrite = await call(collaborator, "Cursor", "orgbrain_memories_propose", {
      item: { external_key: privateKey.external_key, project_id: project, content: "Overwrite the private rule." }
    });
    await expect(call(collaborator, "Cursor", "orgbrain_memories_confirm", {
      confirmation_token: overwrite.confirmation_token, approved: true
    })).rejects.toThrow(/reserved/u);
    expect((await detail(savedPrivate.memory_id)).memory).toBeNull();
  } finally {
    sql.close();
  }
});

const healthTenant = "retrieval-health";
const healthProject = "fixture";
const healthPrincipal = "user:tester";
const healthQuery = { project_id: healthProject, q: "marigold" };

function configureHealthyRetrievalProviders(env: Env) {
  env.AI = { async run(model: string) {
    if (model.includes("reranker")) return { response: [{ id: 0, score: 0.99 }, { id: 1, score: 0.98 }] };
    return { data: [[1, 0]] };
  } } as unknown as Env["AI"];
  env.MEMORY_VECTOR_INDEX_V3 = {
    async describe() { return {}; },
    async query() { return { matches: [] }; }
  } as unknown as Env["MEMORY_VECTOR_INDEX_V3"];
}

async function withRetrievalHealthFixture(
  run: (fixture: ReturnType<typeof memoryD1Fixture>, addMemory: (name: string) => Promise<string>) => Promise<void>
) {
  const fixture = memoryD1Fixture();
  const { env, sql } = fixture;
  try {
    env.API_RATE_LIMITER = { async limit() { return { success: true }; } } as Env["API_RATE_LIMITER"];
    sql.prepare("INSERT INTO principal_role_assignments(id,tenant_id,project_id,principal,role,created_by_principal,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(healthPrincipal, healthTenant, healthProject, healthPrincipal, "contributor", healthPrincipal, 1, 1);
    const call = memoryToolCaller(env, healthTenant);
    await run(fixture, async (name) => {
      const proposal = await call(healthPrincipal, "Codex", "orgbrain_memories_propose", {
        source: "fixture", item: {
          external_key: name, summary: `Marigold ${name}`, project_id: healthProject,
          tags: ["curated-memory"], content: `Marigold ${name} reports use the SILVER suffix.`
        }
      });
      const saved = await call(healthPrincipal, "Codex", "orgbrain_memories_confirm", {
        confirmation_token: proposal.confirmation_token, approved: true
      });
      sql.prepare("UPDATE memories SET confidence_score = 0.95 WHERE id = ?").run(saved.memory_id);
      sql.prepare("UPDATE memory_retrieval_units SET created_at = 1 WHERE memory_id = ?").run(saved.memory_id);
      return saved.memory_id as string;
    });
  } finally {
    sql.close();
  }
}

it("returns ready v4 evidence through MCP without v3 extraction warnings or lag", async () => {
  await withRetrievalHealthFixture(async ({ env, sql }, addMemory) => {
    const memoryId = await addMemory("target");
    const projectedAt = Date.now() - 2_000;
    sql.prepare(`UPDATE memory_retrieval_units_v4
      SET extraction_state = 'ready', degraded_reason = NULL, extractor_version = 'fixture-v4', created_at = ?
      WHERE memory_id = ?`).run(projectedAt, memoryId);

    configureHealthyRetrievalProviders(env);

    const call = memoryToolCaller(env, healthTenant);
    const retrieve = () => call(healthPrincipal, "Codex", "orgbrain_memories_retrieve_context", healthQuery);
    const before = Date.now();
    const context = await retrieve();
    expect(context.search_mode).toBe("hybrid_v4");
    expect(context.evidence_bundle.evidence).toEqual([
      expect.objectContaining({ memory_id: memoryId, extraction_state: "ready" })
    ]);
    expect(context.meta.retrieval).toMatchObject({
      degraded: false, degraded_reasons: [], extractor_version: "fixture-v4"
    });
    expect(context.meta.retrieval.projection_lag_ms).toBeGreaterThanOrEqual(before - projectedAt);
    expect(context.meta.retrieval.projection_lag_ms).toBeLessThanOrEqual(Date.now() - projectedAt);
    expect(context.evidence_bundle).toMatchObject({
      evidence_status: "sufficient", answer_guidance: { response_mode: "answer" }
    });

    env.EVIDENCE_DISPOSITION_MODE = "shadow";
    sql.prepare("UPDATE memories SET confidence_score = 0.25 WHERE id = ?").run(memoryId);
    const lowConfidence = await retrieve();
    expect(lowConfidence.meta.retrieval.degraded).toBe(false);
    expect(lowConfidence.evidence_bundle).toMatchObject({
      evidence_status: "degraded", degraded_reasons: ["low_confidence_evidence"],
      answer_guidance: { response_mode: "answer_with_warning" }
    });
  });
});

it("retains v4 degradation, missing projections and provider outages for returned results", async () => {
  await withRetrievalHealthFixture(async ({ env, sql }, addMemory) => {
    const ready = await addMemory("ready");
    const degraded = await addMemory("pending");
    const missing = await addMemory("unprojected");
    const setProjection = sql.prepare(`UPDATE memory_retrieval_units_v4
      SET extraction_state = ?, degraded_reason = ?, extractor_version = ?, created_at = ?
      WHERE memory_id = ?`);
    const projectedAt = Date.now() - 2_000;
    setProjection.run("ready", null, "fixture-v4", projectedAt, ready);
    setProjection.run("degraded", "semantic_index_pending", "older-v4", projectedAt - 1_000, degraded);
    sql.prepare("DELETE FROM memory_retrieval_units_v4_fts WHERE memory_id = ?").run(missing);
    sql.prepare("DELETE FROM memory_retrieval_units_v4 WHERE memory_id = ?").run(missing);

    const options = { tenantId: healthTenant, projectId: healthProject, q: healthQuery.q, principalId: healthPrincipal };
    const before = Date.now();
    const mixed = await searchTenantRetrievalUnitsV4(env.OPEN_BRAIN_DB, options);
    expect(mixed.results.map(({ id }) => id).sort()).toEqual([ready, degraded, missing].sort());
    expect(mixed.meta.retrieval).toMatchObject({
      degraded: true, extractor_version: "fixture-v4"
    });
    expect(new Set(mixed.meta.retrieval?.degraded_reasons)).toEqual(new Set([
      "semantic_provider_unavailable", "reranker_unavailable", "semantic_index_pending", "v4_projection_missing"
    ]));
    expect(mixed.meta.retrieval?.projection_lag_ms).toBeGreaterThanOrEqual(before - projectedAt);
    expect(mixed.meta.retrieval?.projection_lag_ms).toBeLessThanOrEqual(Date.now() - projectedAt);

    const missingOnly = await searchTenantRetrievalUnitsV4(env.OPEN_BRAIN_DB, {
      ...options, q: "unprojected", semanticHits: [], rerankerScores: new Map()
    });
    expect(missingOnly.results.map(({ id }) => id)).toEqual([missing]);
    expect(missingOnly.meta.retrieval).toMatchObject({
      degraded: true, degraded_reasons: ["v4_projection_missing"], extractor_version: null, projection_lag_ms: null
    });

    const v3 = await searchTenantRetrievalUnitsV3(env.OPEN_BRAIN_DB, {
      ...options, semanticHits: [], rerankerScores: new Map()
    });
    expect(v3.results).toHaveLength(3);
    expect(v3.meta.retrieval).toMatchObject({
      degraded: true, degraded_reasons: ["atomic_extractor_not_configured"], extractor_version: "1"
    });
    expect(v3.meta.retrieval?.projection_lag_ms).toBeGreaterThanOrEqual(before - 1);
  });
});

it("uses only the packed MCP evidence for v4 projection health", async () => {
  await withRetrievalHealthFixture(async ({ env, sql }, addMemory) => {
    const ready = await addMemory("ready");
    const pending = await addMemory("pending");
    const readyAt = Date.now() - 12_000;
    const setProjection = sql.prepare(`UPDATE memory_retrieval_units_v4
      SET extraction_state = ?, degraded_reason = ?, extractor_version = ?, created_at = ?
      WHERE memory_id = ?`);
    setProjection.run("ready", null, "returned-v4", readyAt, ready);
    setProjection.run("degraded", "semantic_index_pending", "pending-v4", readyAt + 10_000, pending);
    // Keep the pending memory in the v3 channel and make the ready result rank first.
    sql.prepare("DELETE FROM memory_retrieval_units_v4_fts WHERE memory_id = ?").run(pending);
    configureHealthyRetrievalProviders(env);
    const call = memoryToolCaller(env, healthTenant);
    const retrieve = (top_k: number, token_budget = 2_000) =>
      call(healthPrincipal, "Codex", "orgbrain_memories_retrieve_context", { ...healthQuery, top_k, token_budget });
    const before = Date.now();

    const mixed = await retrieve(2);
    expect(mixed.results.map(({ id }: { id: string }) => id)).toEqual([ready, pending]);
    expect(mixed.meta.retrieval).toMatchObject({
      degraded: true, degraded_reasons: ["semantic_index_pending"], extractor_version: "pending-v4"
    });
    expect(mixed.evidence_bundle.answer_guidance.response_mode).toBe("answer_with_warning");

    const expectOnlyReady = (context: Awaited<ReturnType<typeof retrieve>>) => {
      expect(context.results.map(({ id }: { id: string }) => id)).toEqual([ready]);
      expect(context.evidence_bundle.evidence).toEqual([
        expect.objectContaining({ memory_id: ready, extraction_state: "ready" })
      ]);
      expect(context.meta.retrieval).toMatchObject({
        degraded: false, degraded_reasons: [], extractor_version: "returned-v4"
      });
      expect(context.meta.retrieval.projection_lag_ms).toBeGreaterThanOrEqual(before - readyAt);
      expect(context.meta.retrieval.projection_lag_ms).toBeLessThanOrEqual(Date.now() - readyAt);
      expect(context.evidence_bundle).toMatchObject({
        evidence_status: "sufficient", answer_guidance: { response_mode: "answer" }
      });
    };

    expectOnlyReady(await retrieve(1));
    sql.prepare("UPDATE memory_retrieval_units_v4 SET source_ref_json = ? WHERE memory_id = ?")
      .run(JSON.stringify({ ref: `file:${"a".repeat(1_000)}` }), pending);
    expectOnlyReady(await retrieve(2, 512));

    sql.prepare("DELETE FROM memory_retrieval_units_v4 WHERE memory_id = ?").run(pending);
    const unprojected = await retrieve(2);
    expect(unprojected.results.map(({ id }: { id: string }) => id)).toEqual([ready, pending]);
    expect(unprojected.meta.retrieval).toMatchObject({
      degraded: true, degraded_reasons: ["v4_projection_missing"], extractor_version: "returned-v4"
    });
    expect(unprojected.evidence_bundle.answer_guidance.response_mode).toBe("answer_with_warning");

    delete env.MEMORY_VECTOR_INDEX_V3;
    const outage = await retrieve(1);
    expect(outage.meta.retrieval).toMatchObject({
      degraded: true, degraded_reasons: ["semantic_provider_unavailable"], extractor_version: "returned-v4"
    });
    expect(outage.evidence_bundle.answer_guidance.response_mode).toBe("answer_with_warning");
  });
});

it("reports missing current v4 projection when refresh leaves only stale ready units", async () => {
  await withRetrievalHealthFixture(async ({ env, sql }) => {
    const call = memoryToolCaller(env, healthTenant);
    await call(healthPrincipal, "Codex", "orgbrain_memories_upsert", {
      source: "fixture", items: [{
        external_key: "stale", project_id: healthProject,
        summary: "Marigold stale", content: "Marigold stale reports use the SILVER suffix."
      }]
    });
    const { id: memoryId } = sql.prepare("SELECT id FROM memories WHERE tenant_id = ? AND external_key = ?")
      .get(healthTenant, "stale") as { id: string };
    sql.prepare("UPDATE memories SET confidence_score = 0.95 WHERE id = ?").run(memoryId);
    sql.prepare(`UPDATE memory_retrieval_units_v4
      SET extraction_state = 'ready', degraded_reason = NULL, extractor_version = 'fixture-v4'
      WHERE memory_id = ?`).run(memoryId);
    configureHealthyRetrievalProviders(env);
    const retrieve = () => call(healthPrincipal, "Codex", "orgbrain_memories_retrieve_context", {
      ...healthQuery, top_k: 1
    });
    expect((await retrieve()).meta.retrieval).toMatchObject({
      degraded: false, extractor_version: "fixture-v4"
    });

    const refreshed = await call(healthPrincipal, "Codex", "orgbrain_memories_refresh", { memory_id: memoryId });
    expect(refreshed.version).toBe(2);
    const context = await retrieve();
    expect(context.results).toEqual([expect.objectContaining({ id: memoryId, current_version: 2 })]);
    expect(context.evidence_bundle.evidence).toEqual([expect.objectContaining({
      memory_id: memoryId, extraction_state: "degraded",
      text: "Marigold stale reports use the SILVER suffix."
    })]);
    const missingProjection = {
      degraded: true, degraded_reasons: ["v4_projection_missing"],
      extractor_version: null, projection_lag_ms: null
    };
    expect(context.meta.retrieval).toMatchObject(missingProjection);
    expect(context.evidence_bundle.answer_guidance.response_mode).toBe("answer_with_warning");

    const search = await searchTenantRetrievalUnitsV4(env.OPEN_BRAIN_DB, {
      tenantId: healthTenant, projectId: healthProject, q: healthQuery.q, principalId: healthPrincipal,
      semanticHits: [], rerankerScores: new Map()
    });
    expect(search.results).toEqual([expect.objectContaining({ id: memoryId, current_version: 2 })]);
    expect(search.meta.retrieval).toMatchObject(missingProjection);
  });
});
