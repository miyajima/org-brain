import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { handleOrgBrainMcpRequest, mountMcp } from "../src/mcp";
import type { McpAuthResult } from "../src/mcp-security";
import type { Env } from "../src/types";
import { memoryD1Fixture } from "./fixtures/memory-d1";

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": {
    name: "orgbrain-test-client",
    version: "1.0.0"
  }
};

function testEnv(): Env {
  return {
    MCP_AUTH_MODE: "dual",
    MCP_SERVICE_TOKENS_JSON: JSON.stringify({
      tokens: [{
        client_id: "token-1",
        client_secret: "secret-1",
        principal: "service:test",
        tenants: ["default"]
      }]
    }),
    API_RATE_LIMITER: {
      async limit() {
        return { success: true };
      }
    }
  } as unknown as Env;
}

function modernRequest(
  method: string,
  id: number,
  options: { name?: string; args?: object; full?: boolean; path?: string } = {}
) {
  const { name, args, full, path = "/mcp" } = options;
  return new Request(`https://example.com${path}${full ? "?catalog=full" : ""}`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "cf-access-client-id": "token-1",
      "cf-access-client-secret": "secret-1",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {})
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { _meta: MODERN_META, ...(name ? { name, arguments: args } : {}) }
    })
  });
}

async function readJsonRpc(response: Response) {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error("MCP event stream returned no data event");
    return JSON.parse(data.slice("data: ".length)) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function countSchemaProperties(schema: unknown): number {
  if (!schema || typeof schema !== "object") return 0;
  const properties = "properties" in schema && schema.properties && typeof schema.properties === "object"
    ? Object.keys(schema.properties).length
    : 0;
  return Object.values(schema).reduce<number>((total, child) => total + countSchemaProperties(child), properties);
}

const oauthAuth = {
  principal: "user:test",
  tenantId: "default",
  allowedTenants: ["default"],
  source: "oauth",
  defaultRole: "reader",
  runtimeActor: "principal:user:test",
  scopes: ["orgbrain:read", "orgbrain:write"]
} satisfies McpAuthResult;

type ListedTool = { name: string; description?: string; inputSchema: object };

const catalogEnv: Env = { ...testEnv(), ORGBRAIN_AMP_ENABLED: "true" };
const context = { waitUntil() {} } as unknown as ExecutionContext;

async function listCatalog(env = catalogEnv, auth: McpAuthResult = oauthAuth, full = false) {
  const response = await handleOrgBrainMcpRequest(
    modernRequest("tools/list", 1, { full, path: auth.source === "oauth" ? "/mcp" : "/" }),
    env, context, auth
  );
  expect(response.status).toBe(200);
  const { result } = await response.json() as { result: { tools: ListedTool[] } };
  return result.tools;
}

function callTool(name: string, args: object, env = catalogEnv, auth: McpAuthResult = oauthAuth) {
  return handleOrgBrainMcpRequest(modernRequest("tools/call", 1, { name, args }), env, context, auth);
}

async function readToolResult(response: Response) {
  expect(response.status).toBe(200);
  const body = await readJsonRpc(response) as {
    result?: { isError?: boolean; content: Array<{ text: string }> };
    error?: unknown;
  };
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  return body.result!;
}

describe.each(["refresh", "suppress"] as const)("MCP memory %s authorization", (action) => {
  const adminAuth: McpAuthResult = {
    ...oauthAuth,
    defaultRole: "tenant_admin",
    scopes: [...oauthAuth.scopes, "orgbrain:admin"]
  };
  const legacyTool = `orgbrain_memories_${action}`;
  const cases = [
    { name: "admin fallback with admin scope", auth: adminAuth, canManageAll: true },
    {
      name: "assigned tenant admin with admin scope",
      auth: { ...adminAuth, defaultRole: "contributor" },
      role: "tenant_admin",
      canManageAll: true
    },
    { name: "downscoped admin", auth: { ...adminAuth, scopes: oauthAuth.scopes }, canManageAll: false },
    { name: "admin fallback overridden by contributor assignment", auth: adminAuth, role: "contributor", canManageAll: false },
    { name: "project-bound admin", auth: { ...adminAuth, projectId: "fixture" }, canManageAll: false },
    { name: "contributor", auth: { ...oauthAuth, defaultRole: "contributor" }, canManageAll: false }
  ] satisfies Array<{ name: string; auth: McpAuthResult & { projectId?: string }; role?: string; canManageAll: boolean }>;

  describe.each([legacyTool, "orgbrain_memories_maintain"])("%s", (tool) => {
    it.each(cases)("$name", async ({ auth, role, canManageAll }) => {
      const { env, sql } = memoryD1Fixture();
      Object.assign(env, testEnv());
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        if (role) {
          sql.prepare(`INSERT INTO principal_role_assignments(
            id, tenant_id, principal, role, created_by_principal, created_at, updated_at
          ) VALUES ('role', 'default', ?, ?, 'user:admin', 1, 1)`).run(auth.principal, role);
        }
        const outcomes = [];
        for (const [memoryId, owner] of [
          ["own", auth.principal], ["other", "user:other"], ["unowned", null]
        ] as const) {
          sql.prepare(`INSERT INTO memories(
            id, tenant_id, project_id, content, summary, source, created_at, current_version, owner_principal
          ) VALUES (?, 'default', 'fixture', 'Test memory', 'Test memory', 'test', 1, 1, ?)`).run(memoryId, owner);
          const payload = {
            memory_id: memoryId,
            ...(action === "refresh" ? { confidence_delta: 0.1 } : { reason: "Test suppression" })
          };
          const args = tool === legacyTool ? payload : { action, payload };
          const result = await readToolResult(await callTool(tool, args, env, auth));
          const allowed = canManageAll || owner === auth.principal;
          if (allowed) {
            expect(result.isError, result.content[0].text).not.toBe(true);
          } else {
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain("Only the memory owner or a tenant admin can change this memory");
            expect(logError).toHaveBeenLastCalledWith(expect.stringContaining('"error_code":"memory_owner_required","error_status":403'));
          }
          expect(sql.prepare("SELECT current_version, lifecycle_state FROM memories WHERE id = ?").get(memoryId))
            .toMatchObject({
              current_version: allowed ? 2 : 1,
              lifecycle_state: allowed && action === "suppress" ? "suppressed" : "active"
            });
          outcomes.push(allowed ? "succeeded" : "failed");
        }
        expect(sql.prepare("SELECT outcome FROM audit_events WHERE principal = ? AND action = ? ORDER BY rowid")
          .all(auth.principal, `mcp.${legacyTool}`)).toEqual(outcomes.map(outcome => ({ outcome })));
      } finally {
        logError.mockRestore();
        sql.close();
      }
    });
  });
});

describe("interactive MCP catalog", () => {
  it("lists 50 described tools within the Antigravity budget", async () => {
    const tools = await listCatalog();
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    // Antigravity caches the name, description and parameters from each MCP entry.
    const cached = tools.map(({ name, description, inputSchema }) => ({
      name, description, parameters: inputSchema
    }));
    expect(cached).toHaveLength(50);
    expect(cached.length).toBeLessThanOrEqual(55);
    expect(bytes(cached)).toBeLessThanOrEqual(50_000);
    if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.ORGBRAIN_REPORT_MCP_BUDGET === "1") {
      console.info({
        tools: cached.length,
        cachedBytes: bytes(cached),
        mcpBytes: bytes(tools),
        largestToolBytes: Math.max(...cached.map(bytes)),
        largestPropertyCount: Math.max(...cached.map(tool => countSchemaProperties(tool.parameters)))
      });
    }
    const search = cached.find(tool => tool.name === "orgbrain_memories_search");
    expect(search?.parameters).toMatchObject({
      properties: { use_context: {
        type: "object",
        additionalProperties: true,
        description: expect.stringContaining("max 600")
      } }
    });
    expect(search?.parameters).not.toHaveProperty("properties.use_context.properties");
    expect(cached.find(tool => tool.name === "orgbrain_wiki_amp_save")?.parameters).toMatchObject({
      properties: { memory: { description: expect.stringContaining(
        "event ({date,environment,outcome}; required when basis is observed_execution or reported_execution)"
      ) } }
    });
    for (const tool of cached) {
      expect(tool.description?.trim(), tool.name).toBeTruthy();
      expect(bytes(tool), tool.name).toBeLessThan(2600);
      expect(countSchemaProperties(tool.parameters), tool.name).toBeLessThanOrEqual(33);
    }
  });

  it("applies feature and client gates and keeps aliases in the full catalog", async () => {
    const names = async (env = catalogEnv, auth: McpAuthResult = oauthAuth, full = false) =>
      (await listCatalog(env, auth, full)).map(tool => tool.name);
    const flagTools = [
      "orgbrain_resource_search", "orgbrain_resource_decisions", "orgbrain_decision_resources",
      "orgbrain_prompt_recall", "orgbrain_domain_recall_feedback", "orgbrain_memory_commit_verified"
    ];
    const capture = "orgbrain_memory_extraction_enqueue";
    const hooks = ["orgbrain_memories_capture_rationale", "orgbrain_memory_observe", "orgbrain_learning_batch_ingest"];
    const aliases = [
      ...actionCases.map(([, , alias]) => `orgbrain_${alias}`),
      "orgbrain_memory_use_context_record", "orgbrain_memory_use_evaluate", "orgbrain_memory_use_revoke"
    ];
    const defaults = await names();
    expect(defaults).toContain("orgbrain_memory_impact_metrics");
    for (const name of [...flagTools, capture, ...hooks, ...aliases]) expect(defaults).not.toContain(name);
    const enabled = await names({
      ...catalogEnv, KNOWLEDGE_RESOURCE_INGESTION_ENABLED: "true", DECISION_RESOURCE_LINKS_ENABLED: "true",
      DOMAIN_RECALL_MODE: "shadow", VERIFIED_INGESTION_MODE: "beta"
    });
    expect(enabled.filter(name => !defaults.includes(name)).sort()).toEqual(flagTools.sort());
    const recall = await names(catalogEnv, { ...oauthAuth, clientPurpose: "recall" });
    expect(recall).toEqual(expect.arrayContaining(["orgbrain_prompt_recall", "orgbrain_domain_recall_feedback"]));
    const captureCatalog = await names(catalogEnv, { ...oauthAuth, clientPurpose: "capture" });
    expect(captureCatalog).toContain(capture);
    for (const name of hooks) expect(captureCatalog).not.toContain(name);
    const full = await names(catalogEnv, oauthAuth, true);
    expect(full).toHaveLength(100);
    expect(full).toEqual(expect.arrayContaining([...defaults, ...aliases, ...flagTools, capture, ...hooks]));
    const service = { ...oauthAuth, source: "access-service" } satisfies McpAuthResult;
    expect(await names(catalogEnv, service)).toEqual(expect.arrayContaining(hooks));
    const installation = { ...service, clientPurpose: "capture", allowedTools: [hooks[0], capture] } satisfies McpAuthResult;
    expect((await names(catalogEnv, installation)).sort()).toEqual([hooks[0], capture].sort());
    expect((await names(catalogEnv, installation, true)).sort()).toEqual([hooks[0], capture].sort());
    const withoutAmp = await names(testEnv());
    expect(withoutAmp.some(name => name.startsWith("orgbrain_wiki_") || name.startsWith("orgbrain_project_index_"))).toBe(false);
  });

  const actionCases = [
    ["messages_mutate", "send", "messages_send", "body"],
    ["messages_mutate", "mark_read", "messages_read", "message_id"],
    ["messages_mutate", "ack", "messages_ack", "message_id"],
    ["project_index_read", "common", "project_index_common_read", "tenant_id"],
    ["project_index_read", "compare", "project_index_compare", "tenant_id"],
    ["project_index_write", "common_publish", "project_index_common_publish", "entries"],
    ["project_index_write", "personal_create", "project_index_personal_create", "source_text"],
    ["project_index_write", "adopt", "project_index_adopt", "personal_hash"],
    ["memory_integrity_read", "issues", "memory_integrity_issues", "project_id"],
    ["memory_integrity_read", "aging_plan", "memory_aging_plan", "project_id"],
    ["memory_integrity_mutate", "feedback_report", "memory_feedback_report", "memory_version"],
    ["memory_integrity_mutate", "feedback_review", "memory_feedback_review", "feedback_id"],
    ["memory_integrity_mutate", "relation_propose", "memory_relation_propose", "from_memory_id"],
    ["memory_integrity_mutate", "relation_review", "memory_relation_review", "relation_id"],
    ["attempts_read", "search", "attempts_search", "query"],
    ["attempts_read", "use_report", "attempt_use_report", "project_id"],
    ["attempts_read", "metrics_report", "attempt_metrics_report", "project_id"],
    ["attempts_write", "record", "attempt_record", "attempt"],
    ["attempts_write", "use_record", "attempt_use_record", "attempt_id"],
    ["attempts_write", "preflight_feedback", "action_preflight_feedback", "preflight_event_id"],
    ["memory_failure_pattern_write", "create", "memory_failure_pattern_create", "pattern_key"],
    ["memory_failure_pattern_write", "update", "memory_failure_pattern_update", "pattern_id"],
    ["memory_telemetry_record", "usage_state", "memory_usage_state_update", "items"],
    ["memory_telemetry_record", "effect", "memory_effect_record", "effect_outcome"],
    ["memory_telemetry_record", "impact_start", "memory_impact_start", "agent_name"],
    ["memory_telemetry_record", "impact_report", "memory_impact_report", "outcome"],
    ["business_category_write", "create", "business_categories_create", "slug"],
    ["business_category_write", "update", "business_categories_update", "category_id"],
    ["conversation_memories_manage", "revise", "conversation_memories_revise", "expected_revision"],
    ["conversation_memories_manage", "cancel", "memories_confirmation_cancel", "reason"],
    ["memories_maintain", "refresh", "memories_refresh", "confidence_delta"],
    ["memories_maintain", "suppress", "memories_suppress", "reason"],
    ["task_read", "get", "task_get", "task_id"],
    ["task_read", "events", "task_events", "cursor"],
    ["domain_query", "context", "domain_context", "object_id"],
    ["domain_query", "managed_objects", "managed_object_search", "type_key"],
    ["domain_query", "metrics", "metric_query", "metric_keys"]
  ] as const;

  it.each(actionCases)("validates %s/%s and legacy %s against the same fields", async (tool, action, alias, field) => {
    const projectScope = tool.startsWith("project_index_") ? { project_id: "fixture" } : {};
    const badArgument = { [field]: {} };
    const canonicalArgs = field === "tenant_id"
      ? { ...projectScope, action, ...badArgument }
      : { ...projectScope, action, payload: badArgument };
    const [canonical, legacy] = await Promise.all([
      callTool(`orgbrain_${tool}`, canonicalArgs).then(readToolResult),
      callTool(`orgbrain_${alias}`, { ...projectScope, ...badArgument }).then(readToolResult)
    ]);
    for (const result of [canonical, legacy]) {
      expect(result.isError, result.content[0].text).toBe(true);
      expect(result.content[0].text).toContain(field);
    }
  });

  it.each([
    ["record", "memory_use_context_record"],
    ["evaluate", "memory_use_evaluate"],
    ["revoke", "memory_use_revoke"]
  ])("passes %s to memory-use service validation and preserves the %s alias", async (action, alias) => {
    const { env, sql } = memoryD1Fixture();
    Object.assign(env, testEnv(), { ORGBRAIN_USE_COLLECT: "true" });
    const auth = { ...oauthAuth, defaultRole: "contributor" } satisfies McpAuthResult;
    try {
      const canonical = await readToolResult(await callTool("orgbrain_memory_use_write", { action, payload: {} }, env, auth));
      const legacy = await readToolResult(await callTool(`orgbrain_${alias}`, { payload: {} }, env, auth));
      expect(canonical).toEqual(legacy);
      expect(canonical.isError, canonical.content[0].text).toBe(true);
      expect(canonical.content[0].text).toMatch(action === "record" ? /required|invalid/iu : /Use context not found/iu);
    } finally {
      sql.close();
    }
  });

  it("rejects unknown actions and still accepts calls to hidden hook names", async () => {
    const invalid = await readToolResult(await callTool("orgbrain_task_read", { action: "invalid" }));
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("action");
    const hidden = [
      ["orgbrain_memories_capture_rationale", { items: 42 }, "items"],
      ["orgbrain_memory_observe", {}, "schema_version"],
      ["orgbrain_learning_batch_ingest", { commitments: 42 }, "commitments"]
    ] as const;
    for (const [name, payload, field] of hidden) {
      const result = await readToolResult(await callTool(name, payload));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(field);
    }
  });

  it("runs canonical and legacy message mutations with the same audited workflow", async () => {
    const { env, sql } = memoryD1Fixture();
    Object.assign(env, testEnv());
    const auth = { ...oauthAuth, defaultRole: "contributor" } satisfies McpAuthResult;
    const call = async (name: string, args: object) => {
      const result = await readToolResult(await callTool(name, args, env, auth));
      expect(result, result.content[0]?.text).not.toHaveProperty("isError", true);
      return JSON.parse(result.content[0].text);
    };
    try {
      const target = { target_type: "principal", target_key: auth.principal };
      const original = { ...target, body: "Synthetic handoff", idempotency_key: "catalog-test" };
      const canonical = await call("orgbrain_messages_mutate", { action: "send", payload: original });
      const legacy = await call("orgbrain_messages_send", original);
      expect(canonical.message_id).toBe(legacy.message_id);
      expect(canonical.message_id).toEqual(expect.any(String));
      const payload = { ...target, message_id: canonical.message_id };
      await call("orgbrain_messages_mutate", { action: "mark_read", payload });
      expect(await call("orgbrain_messages_get", payload)).toMatchObject({ status: "read" });
      await call("orgbrain_messages_mutate", { action: "ack", payload });
      expect(await call("orgbrain_messages_get", payload)).toMatchObject({ status: "acked" });
      for (const action of ["send", "read", "ack"]) {
        expect(Number(sql.prepare("SELECT count(*) AS n FROM audit_events WHERE action=?")
          .get(`mcp.orgbrain_messages_${action}`)?.n)).toBeGreaterThan(0);
      }
    } finally {
      sql.close();
    }
  });

  it("recalls a project handoff and memory through MCP, with both opt-outs", async () => {
    const { env, sql } = memoryD1Fixture();
    Object.assign(env, testEnv());
    const auth = { ...oauthAuth, defaultRole: "contributor" } satisfies McpAuthResult;
    const project = { project_id: "recall" };
    const call = async (tool: string, args: object) => {
      const result = await readToolResult(await callTool(tool, args, env, auth));
      expect(result.isError, result.content[0].text).not.toBe(true);
      return JSON.parse(result.content[0].text);
    };
    try {
      const handoff = await call("orgbrain_handoff_send", {
        ...project, target_type: "project", target_key: "recall", summary: "Rollback needs a checksum.",
        decisions: [{ decision: "Rollback must use a checksum." }]
      });
      const normalMessage = sql.prepare(`INSERT INTO agent_messages(
        id, tenant_id, project_id, thread_id, sender_principal, target_type, target_key, body, metadata_json, created_at
      ) VALUES(?, 'default', 'recall', ?, 'user:test', 'project', 'recall', 'Ordinary message', ?, ?)`);
      for (let index = 0; index < 10; index += 1) {
        const id = `normal-${index}`;
        normalMessage.run(id, id, index === 0 ? "invalid JSON" : null, Date.now() + index + 1);
      }
      const memory = "Rollback checksum evidence from the test release.";
      const insert = sql.prepare(`INSERT INTO memories(id, tenant_id, project_id, content, summary, source, created_at,
        owner_principal, scope_type, scope_key, tags_json) VALUES(?,'default',?,?,?,'test',?,'user:test','tenant','default','["curated-memory"]')`);
      insert.run("recall-memory", "recall", memory, memory, Date.now());
      insert.run("other-memory", "other", memory, memory, Date.now());
      const index = sql.prepare("INSERT INTO memories_fts(memory_id, tenant_id, content) VALUES(?,'default',?)");
      index.run("recall-memory", memory);
      index.run("other-memory", memory);
      const task = { ...project, task: { title: "Rollback checksum" } };
      const recalled = await call("orgbrain_context_enrich", task);
      expect(recalled.activeHandoffs).toEqual([expect.objectContaining({
        message_id: handoff.message_id, summary_excerpt: "Rollback needs a checksum.",
        read_tool: "orgbrain_messages_get"
      })]);
      expect(recalled.relatedMemories).toEqual([expect.objectContaining({
        id: "recall-memory", summary: memory, read_tool: "orgbrain_memories_retrieve_context"
      })]);
      expect(recalled).toMatchObject({ decisionContext: [], confidence: 0, requiresHumanReview: true });
      expect(await call("orgbrain_context_enrich", { ...task, include_handoffs: false, include_related_memories: false }))
        .toMatchObject({ activeHandoffs: [], relatedMemories: [] });
      expect(sql.prepare("SELECT COUNT(*) AS n FROM memory_usage_events WHERE capability = 'memory_search'").get()?.n).toBe(0);
      expect(sql.prepare("SELECT last_accessed_at FROM memories WHERE id = 'recall-memory'").get()?.last_accessed_at).toBeNull();
    } finally {
      sql.close();
    }
  });

  it.each([
    "messages_mutate", "project_index_write", "memory_use_write", "memory_integrity_mutate",
    "attempts_write", "memory_failure_pattern_write", "memory_telemetry_record", "business_category_write",
    "conversation_memories_manage", "memories_maintain", "messages_send", "project_index_adopt"
  ])("requires write OAuth scope for orgbrain_%s", async suffix => {
    const response = await callTool(`orgbrain_${suffix}`, {}, catalogEnv, { ...oauthAuth, scopes: ["orgbrain:read"] });
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('scope="orgbrain:write"');
  });
});

describe("MCP 2026-07-28 stateless transport", () => {
  it("publishes all four AMP tools with portable patterns and explicit exclusions", async () => {
    const app = new Hono<{ Bindings: Env }>();
    mountMcp(app);
    const env = { ...testEnv(), ORGBRAIN_AMP_ENABLED: "true" } as const;
    const response = await app.fetch(modernRequest("tools/list", 1), env, {} as ExecutionContext);
    expect(response.status).toBe(200);
    const body = await response.json() as { result: { tools: Array<{ name: string; inputSchema: object }> } };
    for (const action of ["save", "search", "read", "validate"]) {
      const tool = body.result.tools.find(({ name }) => name === `orgbrain_wiki_amp_${action}`);
      expect(tool?.inputSchema).toMatchObject({ properties: { path: { not: { pattern: expect.any(String) } } } });
      expect(JSON.stringify(tool?.inputSchema)).not.toMatch(/\(\?[=!<]/u);
      if (action === "search" || action === "read") {
        expect(tool?.inputSchema).toMatchObject({ properties: { facts: { propertyNames: {
          not: { enum: ["__proto__", "constructor", "prototype"] }
        } } } });
      }
    }
  });

  it.each([
    { name: "orgbrain_wiki_amp_save", byteLimit: 2200, propertyLimit: 25 },
    { name: "orgbrain_memories_search", byteLimit: 2600, propertyLimit: 33 }
  ])("keeps $name within the Antigravity cache budget", async ({ name, byteLimit, propertyLimit }) => {
    const app = new Hono<{ Bindings: Env }>();
    mountMcp(app);
    const response = await app.fetch(modernRequest("tools/list", 1), {
      ...testEnv(), ORGBRAIN_AMP_ENABLED: "true"
    }, {} as ExecutionContext);
    expect(response.status).toBe(200);
    const { result } = await response.json() as {
      result: { tools: Array<{ name: string; description: string; inputSchema: object }> }
    };
    const tool = result.tools.find(entry => entry.name === name);
    expect(tool).toBeDefined();
    const cached = { name, description: tool!.description, parameters: tool!.inputSchema };
    expect(new TextEncoder().encode(JSON.stringify(cached)).byteLength).toBeLessThan(byteLimit);
    expect(countSchemaProperties(cached.parameters)).toBeLessThanOrEqual(propertyLimit);
  });

  it("serves discovery and tool catalogs without a protocol session", async () => {
    const app = new Hono<{ Bindings: Env }>();
    mountMcp(app);
    const env = testEnv();
    const ctx = {} as ExecutionContext;

    const discovery = await app.fetch(modernRequest("server/discover", 1), env, ctx);
    const discoveryBody = await discovery.json() as {
      result?: {
        supportedVersions?: string[];
        ttlMs?: number;
        cacheScope?: string;
        resultType?: string;
        _meta?: Record<string, unknown>;
      };
    };

    expect(discovery.status).toBe(200);
    expect(discovery.headers.get("mcp-session-id")).toBeNull();
    expect(discoveryBody.result?.supportedVersions).toContain("2026-07-28");
    expect(discoveryBody.result).toMatchObject({
      ttlMs: 300_000,
      cacheScope: "private",
      resultType: "complete"
    });
    expect(discoveryBody.result?._meta).toHaveProperty("io.modelcontextprotocol/serverInfo");

    const tools = await app.fetch(modernRequest("tools/list", 2), { ...env, DOMAIN_RECALL_MODE: "on" }, ctx);
    const toolsBody = await tools.json() as {
      result?: {
        tools?: Array<{ name: string; description?: string }>;
        ttlMs?: number;
        cacheScope?: string;
        resultType?: string;
        _meta?: Record<string, unknown>;
      };
    };

    expect(tools.status).toBe(200);
    expect(tools.headers.get("mcp-session-id")).toBeNull();
    expect(toolsBody).toHaveProperty("result");
    expect(toolsBody.result?.tools?.some((tool) => tool.name === "orgbrain_context_enrich")).toBe(true);
    expect(toolsBody.result?.tools?.find((tool) => tool.name === "orgbrain_prompt_recall")?.description).toContain("cite the trace");
    expect(toolsBody.result?.tools?.find((tool) => tool.name === "orgbrain_domain_recall_feedback")?.description).toContain("範囲が違う");
    expect(toolsBody.result).toMatchObject({
      ttlMs: 300_000,
      cacheScope: "private",
      resultType: "complete"
    });
    expect(toolsBody.result?._meta).toHaveProperty("io.modelcontextprotocol/serverInfo");
  });

  it("rejects ordinary 2025 clients instead of exposing a Remote compatibility lane", async () => {
    const app = new Hono<{ Bindings: Env }>();
    mountMcp(app);
    const env = testEnv();
    const ctx = {} as ExecutionContext;
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "cf-access-client-id": "token-1",
      "cf-access-client-secret": "secret-1"
    };

    const initialize = await app.fetch(new Request("https://example.com/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "legacy-test-client", version: "1.0.0" }
        }
      })
    }), env, ctx);
    const initializeBody = await readJsonRpc(initialize) as { error?: { code?: number; message?: string } };

    expect(initialize.status).toBe(400);
    expect(initialize.headers.get("mcp-session-id")).toBeNull();
    expect(initializeBody.error?.message).toMatch(/unsupported protocol version/i);
  });

  it("returns an OAuth insufficient-scope challenge before a disallowed write call", async () => {
    const request = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "orgbrain_memories_propose"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "orgbrain_memories_propose",
          arguments: { item: { content: "safe test" } },
          _meta: MODERN_META
        }
      })
    });
    const response = await handleOrgBrainMcpRequest(request, testEnv(), {} as ExecutionContext, {
      principal: "user:test",
      tenantId: "default",
      allowedTenants: ["default"],
      source: "oauth",
      defaultRole: "reader",
      runtimeActor: "principal:user:test",
      scopes: ["orgbrain:read"]
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(response.headers.get("www-authenticate")).toContain('scope="orgbrain:write"');
    expect(response.headers.get("www-authenticate")).toContain('resource="https://example.com/mcp"');
  });

  it("advertises the supported protocol when an OAuth client probes with legacy initialize", async () => {
    const request = new Request("https://example.com/mcp", {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "negotiating-client", version: "1.0.0" }
        }
      })
    });
    const auth = {
      principal: "user:test",
      tenantId: "default",
      allowedTenants: ["default"],
      source: "oauth",
      defaultRole: "reader",
      runtimeActor: "principal:user:test",
      scopes: ["orgbrain:read"]
    } satisfies McpAuthResult;
    const env = testEnv();
    const ctx = {} as ExecutionContext;
    const response = await handleOrgBrainMcpRequest(request, env, ctx, auth);
    expect(response.status).toBe(400);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(await readJsonRpc(response)).toMatchObject({
      error: { code: -32022, data: { supported: ["2026-07-28"] } }
    });
    const discovery = await handleOrgBrainMcpRequest(modernRequest("server/discover", 5), env, ctx, auth);
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({ result: { supportedVersions: ["2026-07-28"] } });
  });
});
