import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { LocalMemoryStore } from "../packages/orgbrain-cli/src/lib/local-memory-store.mjs";
import { createLocalMcpHttpHandler, handleLocalMcpRequest } from "../packages/orgbrain-cli/src/local-mcp.mjs";
import { ampJsonSchema } from "../packages/orgbrain-cli/src/lib/agent-memory-protocol.mjs";

const CLI = resolve(process.env.ORGBRAIN_TEST_CLI ?? "packages/orgbrain-cli/src/local-memory.mjs");

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "orgbrain-mcp-protocol-"));
  await chmod(directory, 0o700);
  return {
    dbPath: join(directory, "memory.sqlite"),
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

async function connect(dbPath, { legacy = false, toolProfile = null, featuresFile = `${dbPath}.features.json` } = {}) {
  const args = [CLI, "mcp"];
  if (toolProfile) args.push("--tool-profile", toolProfile);
  if (legacy) {
    args.push(
      "--compat",
      "2025-11-25",
      "--legacy-until",
      new Date(Date.now() + 60_000).toISOString()
    );
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env: { ...getDefaultEnvironment(), ORGBRAIN_LOCAL_DB: dbPath, ORGBRAIN_FEATURES_FILE: featuresFile },
    stderr: "pipe"
  });
  const client = new Client(
    { name: "orgbrain-protocol-test", version: "1.0.0" },
    legacy
      ? {}
      : { versionNegotiation: { mode: { pin: "2026-07-28" }, probe: { timeoutMs: 8_000 } } }
  );
  await client.connect(transport);
  return { client, transport };
}

async function connectHttp(store, toolProfile) {
  const handler = createLocalMcpHttpHandler(store, { toolProfile });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (url, options) => {
      const request = new Request(url, options);
      request.headers.set("host", new URL(request.url).host);
      return handler.fetch(request);
    }
  });
  const client = new Client({ name: "orgbrain-http-test", version: "1.0.0" }, {
    versionNegotiation: { mode: { pin: "2026-07-28" } }
  });
  await client.connect(transport);
  return { client, transport };
}

async function close(connection) {
  await connection.client.close().catch(() => undefined);
  await connection.transport.close().catch(() => undefined);
}

const retainedTools = `
  context_enrich task_context_get memory_use_assess memory_use_history wiki_assess
  domain_recall_feedback business_categories_list memories_confirmation_status
  memories_propose memories_confirm memory_observe learning_batch_ingest memory_capture
  memory_revise memory_suppress memory_delete memory_get memory_version_get memory_search
  memory_retrieve_context action_preflight memory_failure_patterns_list memory_impact_metrics
`.trim().split(/\s+/u);

const groups = {
  memory_use_write: {
    record: ["memory_use_context_record", { payload: { id: "record" } }],
    evaluate: ["memory_use_evaluate", { payload: { id: "evaluate" } }],
    revoke: ["memory_use_revoke", { payload: { id: "revoke" } }]
  },
  memory_integrity_read: {
    issues: ["memory_integrity_issues", { project_id: "catalog" }],
    aging_plan: ["memory_aging_plan", { project_id: "catalog" }]
  },
  memory_integrity_mutate: {
    feedback_report: ["memory_feedback_report", { payload: { memory_id: "missing" } }],
    feedback_review: ["memory_feedback_review", { feedback_id: "missing", decision: "reject" }],
    relation_propose: ["memory_relation_propose", { payload: { from_memory_id: "missing" } }],
    relation_review: ["memory_relation_review", { relation_id: "missing", decision: "reject" }]
  },
  attempts_read: {
    search: ["attempts_search", { project_id: "catalog" }],
    use_report: ["attempt_use_report", { project_id: "catalog" }],
    metrics_report: ["attempt_metrics_report", { project_id: "catalog" }]
  },
  attempts_write: {
    record: ["attempt_record", { attempt: { id: "attempt" } }],
    use_record: ["attempt_use_record", { project_id: "catalog", attempt_id: "missing", stage: "adopted" }],
    preflight_feedback: ["action_preflight_feedback", { project_id: "catalog", preflight_event_id: "missing", verdict: "correct_block" }]
  },
  memory_failure_pattern_write: {
    create: ["memory_failure_pattern_create", { pattern_key: "catalog", label: "Catalog verification" }],
    update: ["memory_failure_pattern_update", { pattern_id: "missing" }]
  },
  memory_telemetry_record: {
    usage_state: ["memory_usage_state_update", { usage_event_id: "missing", items: [] }],
    effect: ["memory_effect_record", { usage_event_id: "missing", idempotency_key: "effect", effect_outcome: "unknown" }],
    impact_start: ["memory_impact_start", { external_run_id: "run", idempotency_key: "start" }],
    impact_report: ["memory_impact_report", { external_run_id: "run", idempotency_key: "report", outcome: "failed" }]
  },
  business_category_write: {
    create: ["business_categories_create", { slug: "catalog", label: "Catalog verification" }],
    update: ["business_categories_update", { category_id: "missing" }]
  },
  domain_query: {
    context: ["domain_context", { query: "catalog verification" }],
    managed_objects: ["managed_object_search", { query: "catalog verification" }],
    metrics: ["metric_query", { project_id: "catalog" }]
  }
};
const toolName = (name) => `orgbrain_${name}`;
const aliases = Object.values(groups).flatMap((actions) => Object.values(actions).map(([name]) => name));
const searchAttempt = {
  id: "catalog-result",
  project_id: "catalog",
  action_key: "catalog:verify",
  action_label: "Verify the catalog",
  target: "Local test catalog",
  outcome: "success",
  result_summary: "Catalog verified",
  performed_at: 1_700_000_000_000,
  source: "test",
  source_key: "catalog-result"
};

function assertSchemaHygiene(value) {
  if (!value || typeof value !== "object") return;
  if (Object.hasOwn(value, "properties")) {
    assert.ok(Object.keys(value.properties).length, "empty schema properties");
  }
  for (const child of Object.values(value)) assertSchemaHygiene(child);
}

test("default and full local MCP catalogs expose the expected tools with or without Wiki", async (t) => {
  const ctx = await fixture();
  t.after(ctx.cleanup);
  const featuresFile = `${ctx.dbPath}.features.json`;
  const previous = process.env.ORGBRAIN_FEATURES_FILE;
  process.env.ORGBRAIN_FEATURES_FILE = featuresFile;
  t.after(() => {
    if (previous === undefined) delete process.env.ORGBRAIN_FEATURES_FILE;
    else process.env.ORGBRAIN_FEATURES_FILE = previous;
  });

  for (const toolProfile of ["default", "full", "answer-ux-readonly"]) {
    await writeFile(featuresFile, JSON.stringify({ features: { llm_wiki: { enabled: false, epoch: 1 } } }));
    const connection = await connect(ctx.dbPath, { toolProfile, featuresFile });
    try {
      for (const enabled of [false, true]) {
        if (enabled) await writeFile(featuresFile, JSON.stringify({ features: { llm_wiki: { enabled, epoch: 2 } } }));
        const { tools } = await connection.client.listTools();
        const direct = await handleLocalMcpRequest(null, { method: "tools/list" }, { toolProfile });
        assert.deepEqual(tools.map(({ name }) => name).sort(), direct.tools.map(({ name }) => name).sort());
        const expected = toolProfile === "answer-ux-readonly"
          ? ["context_enrich", "domain_context"]
          : [...retainedTools, ...Object.keys(groups), ...(toolProfile === "full" ? aliases : [])];
        const additional = tools.filter(({ name }) => !expected.map(toolName).includes(name));
        assert.equal(additional.length, enabled && toolProfile !== "answer-ux-readonly" ? 28 : 0, toolProfile);
        assert.ok(additional.every(({ name }) => name.startsWith("orgbrain_wiki_")));
        assert.deepEqual(tools.filter((tool) => !additional.includes(tool)).map(({ name }) => name).sort(), expected.map(toolName).sort());
        for (const tool of tools) {
          assert.ok(tool.description?.trim(), tool.name);
          assertSchemaHygiene(tool.inputSchema);
        }
        if (toolProfile === "answer-ux-readonly") {
          for (const name of [toolName("domain_query"), toolName("memory_feedback_report"), "orgbrain_wiki_search"]) {
            const params = { name, arguments: { action: "context", payload: { query: "test" } } };
            await assert.rejects(connection.client.callTool(params));
            const request = { method: "tools/call", params };
            if (name === "orgbrain_wiki_search" && !enabled) {
              const rejected = await handleLocalMcpRequest(null, request, { toolProfile });
              assert.equal(rejected.isError, true);
              assert.equal(JSON.parse(rejected.content[0].text).error, "feature_disabled");
            } else {
              await assert.rejects(handleLocalMcpRequest(null, request, { toolProfile }), { code: -32601 });
            }
          }
          continue;
        }
        for (const [name, actions] of Object.entries(groups)) {
          const tool = tools.find((entry) => entry.name === toolName(name));
          assert.deepEqual(tool.inputSchema.required, ["action"]);
          assert.deepEqual(tool.inputSchema.properties.action.enum, Object.keys(actions));
          for (const [action, [, legacyArgs]] of Object.entries(actions)) {
            const fields = Object.keys(legacyArgs.payload ?? legacyArgs);
            for (const description of [tool.description, tool.inputSchema.properties.payload.description]) {
              assert.ok(description.includes(`${action}:`), name);
              for (const field of fields) assert.ok(description.includes(field), `${name}/${action}: ${field}`);
            }
          }
        }
        if (toolProfile === "default") {
          const cached = tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema }));
          const bytes = Buffer.byteLength(JSON.stringify(cached));
          assert.ok(cached.length <= 79);
          assert.ok(bytes <= 50_000);
          t.diagnostic(`Wiki ${enabled ? "on" : "off"}: ${cached.length} tools, ${bytes} Antigravity cache bytes`);
        }
        if (enabled) {
          const save = tools.find(({ name }) => name === "orgbrain_wiki_amp_save");
          assert.match(save.inputSchema.properties.memory.description, /event \(\{date,environment,outcome\};/u);
        }
      }
    } finally {
      await close(connection);
    }
  }
  assertSchemaHygiene(ampJsonSchema());
});

test("all 26 legacy aliases and grouped actions reach the same handlers over stdio, HTTP, and direct requests", async (t) => {
  const ctx = await fixture();
  t.after(ctx.cleanup);
  for (const toolProfile of ["default", "full"]) {
    const dbPath = `${ctx.dbPath}.${toolProfile}`;
    const store = new LocalMemoryStore(`${dbPath}.direct`, { denseEmbeddingProvider: null });
    const httpStore = new LocalMemoryStore(`${dbPath}.http`, { denseEmbeddingProvider: null });
    const stdioStore = new LocalMemoryStore(dbPath, { denseEmbeddingProvider: null });
    for (const fixtureStore of [store, httpStore, stdioStore]) {
      await fixtureStore.recordAttempt("catalog-search", searchAttempt);
      await fixtureStore.recordAttempt("catalog-search", { ...searchAttempt,
        id: "catalog-decoy", action_key: "catalog:other", source_key: "catalog-decoy" });
    }
    const stdio = await connect(dbPath, { toolProfile });
    let http;
    try {
      http = await connectHttp(httpStore, toolProfile);
      const httpNames = (await http.client.listTools()).tools.map(({ name }) => name);
      for (const alias of aliases) assert.equal(httpNames.includes(toolName(alias)), toolProfile === "full");
      for (const [group, actions] of Object.entries(groups)) {
        for (const [action, [alias, args]] of Object.entries(actions)) {
          const search = alias === "attempts_search";
          const payload = search ? { ...args, action_key: searchAttempt.action_key } : args.payload ?? args;
          const params = { name: toolName(alias), arguments: search
            ? { tenant_id: "catalog-search", ...payload }
            : { tenant_id: "catalog-legacy", ...args } };
          const grouped = { name: toolName(group), arguments: {
            tenant_id: search ? "catalog-search" : "catalog-grouped", action, payload
          } };
          const direct = (params) => handleLocalMcpRequest(store, { method: "tools/call", params }, { toolProfile });
          const expected = await direct(params);
          const outcomes = [
            await stdio.client.callTool(params), await direct(grouped), await stdio.client.callTool(grouped),
            await http.client.callTool(params), await http.client.callTool(grouped)
          ];
          for (const result of outcomes) {
            assert.equal(result.isError, expected.isError, `${toolProfile}/${alias}`);
            if (expected.isError) assert.deepEqual(result.content, expected.content, `${toolProfile}/${alias}`);
          }
          if (search) {
            for (const result of [expected, ...outcomes]) {
              const rows = JSON.parse(result.content[0].text);
              assert.deepEqual(rows.map(({ id, action_key, result_summary }) => ({ id, action_key, result_summary })), [
                { id: searchAttempt.id, action_key: searchAttempt.action_key, result_summary: searchAttempt.result_summary }
              ], `${toolProfile}/${alias}`);
            }
          }
        }
      }
    } finally {
      await close(stdio);
      if (http) await close(http);
    }
  }
});

test("grouped integrity writes persist flat and wrapped payloads under the top-level tenant", async (t) => {
  const ctx = await fixture();
  t.after(ctx.cleanup);
  const store = new LocalMemoryStore(ctx.dbPath, { denseEmbeddingProvider: null });
  const tenant = "catalog-integrity";
  const memory = await store.capture({
    tenant_id: tenant, project_id: "catalog", content: "First version used for MCP feedback.", source: "test"
  });
  const other = await store.capture({
    tenant_id: tenant, project_id: "catalog", content: "Second version used for a related MCP record.", source: "test"
  });
  const { client, transport } = await connectHttp(store, "default");
  t.after(() => close({ client, transport }));
  const evidence = [{ type: "document", ref: "TEST-RUNBOOK" }];
  const feedback = { memory_id: memory.memory_id, memory_version: 1, kind: "stale", reason: "Test correction", evidence };
  const relation = { from_memory_id: memory.memory_id, from_version: 1, to_memory_id: other.memory_id, to_version: 1,
    relation: "fixes", evidence };
  for (const [action, fields, field] of [
    ["feedback_report", feedback, "memory_id"], ["relation_propose", relation, "from_memory_id"]
  ]) {
    for (const payload of [fields, { payload: fields }, { ...fields, tenant_id: "other-tenant" }]) {
      const result = await client.callTool({ name: toolName("memory_integrity_mutate"), arguments: { action, tenant_id: tenant, payload } });
      assert.equal(result.isError, false, result.content[0].text);
      const recorded = JSON.parse(result.content[0].text);
      assert.equal(recorded.tenant_id, tenant);
      assert.equal(recorded[field], memory.memory_id);
    }
  }
});

test("strict local MCP negotiates 2026-07-28 and survives a process restart between propose and confirm", async () => {
  const ctx = await fixture();
  let first;
  let second;
  try {
    first = await connect(ctx.dbPath);
    assert.equal(first.client.getProtocolEra(), "modern");
    assert.deepEqual(first.client.getDiscoverResult()?.supportedVersions, ["2026-07-28"]);
    const catalog = await first.client.listTools();
    assert.ok(catalog.tools.some((tool) => tool.name === "orgbrain_memories_propose"));
    assert.ok(catalog.tools.some((tool) => tool.name === "orgbrain_wiki_assess"));
    const wikiResult = await first.client.callTool({ name: "orgbrain_wiki_assess", arguments: {
      project_id: "org-brain", vault: `${ctx.dbPath}.absent-vault`
    } });
    const wiki = JSON.parse(wikiResult.content[0].text);
    assert.equal(wiki.available, false);
    assert.equal(wiki.writes_performed, false);

    const proposed = await first.client.callTool({
      name: "orgbrain_memories_propose",
      arguments: {
        tenant_id: "default",
        item: {
          external_key: "protocol:test-restart-confirmation",
          content: "結論: MCP確認を再起動後も継続する。\n理由: 確認境界をプロセス寿命から分離するため。",
          summary: "MCP確認を再起動後も継続する"
        }
      }
    });
    const proposal = JSON.parse(proposed.content[0].text);
    assert.match(proposal.confirmation_token, /^[0-9a-f-]{36}$/u);
    await close(first);
    first = null;

    second = await connect(ctx.dbPath);
    const confirmed = await second.client.callTool({
      name: "orgbrain_memories_confirm",
      arguments: {
        tenant_id: "default",
        confirmation_token: proposal.confirmation_token,
        approved: true
      }
    });
    const result = JSON.parse(confirmed.content[0].text);
    assert.equal(result.saved, true);
    assert.match(result.memory_id, /^[0-9a-f-]{36}$/u);
  } finally {
    if (first) await close(first);
    if (second) await close(second);
    await ctx.cleanup();
  }
});

test("local MCP reads an exact external-key version and confirmation replay does not duplicate writes", async () => {
  const ctx = await fixture();
  let connection;
  try {
    connection = await connect(ctx.dbPath);
    const propose = async (content) => {
      const response = await connection.client.callTool({
        name: "orgbrain_memories_propose",
        arguments: {
          tenant_id: "default",
          source: "myclone",
          item: {
            external_key: "judgment-profile",
            content,
            summary: "MyClone judgment profile",
            project_id: "myclone",
            tags: ["judgment-profile"]
          }
        }
      });
      return JSON.parse(response.content[0].text);
    };
    const confirm = async (token) => {
      const response = await connection.client.callTool({
        name: "orgbrain_memories_confirm",
        arguments: { tenant_id: "default", confirmation_token: token, approved: true }
      });
      return JSON.parse(response.content[0].text);
    };
    const getVersion = async (version) => {
      const response = await connection.client.callTool({
        name: "orgbrain_memory_version_get",
        arguments: {
          tenant_id: "default",
          source: "myclone",
          external_key: "judgment-profile",
          ...(version == null ? {} : { version })
        }
      });
      return JSON.parse(response.content[0].text);
    };

    const firstProposal = await propose('{"schemaVersion":1,"rules":{"value":"v1"}}');
    const first = await confirm(firstProposal.confirmation_token);
    assert.equal(first.memory_version, 1);
    const replayed = await confirm(firstProposal.confirmation_token);
    assert.deepEqual(replayed, first);

    const secondProposal = await propose('{"schemaVersion":1,"rules":{"value":"v2"}}');
    const second = await confirm(secondProposal.confirmation_token);
    assert.equal(second.memory_id, first.memory_id);
    assert.equal(second.memory_version, 2);

    const historical = await getVersion(1);
    const current = await getVersion(null);
    assert.equal(historical.version, 1);
    assert.equal(historical.current_version, 2);
    assert.equal(historical.is_current, false);
    assert.ok(historical.memory.content.includes('"v1"'));
    assert.equal(current.version, 2);
    assert.equal(current.is_current, true);
    assert.ok(current.memory.content.includes('"v2"'));
  } finally {
    if (connection) await close(connection);
    await ctx.cleanup();
  }
});

test("legacy local MCP is explicit and deadline bounded", async () => {
  const ctx = await fixture();
  let connection;
  try {
    connection = await connect(ctx.dbPath, { legacy: true });
    assert.equal(connection.client.getProtocolEra(), "legacy");
    assert.equal(connection.client.getNegotiatedProtocolVersion(), "2025-11-25");
    const catalog = await connection.client.listTools();
    assert.ok(catalog.tools.some((tool) => tool.name === "orgbrain_memory_search"));
  } finally {
    if (connection) await close(connection);
    await ctx.cleanup();
  }
});

test("strict local MCP rejects an implicit legacy handshake", async () => {
  const ctx = await fixture();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    env: { ...getDefaultEnvironment(), ORGBRAIN_LOCAL_DB: ctx.dbPath },
    stderr: "pipe"
  });
  const client = new Client({ name: "orgbrain-legacy-rejection-test", version: "1.0.0" });
  try {
    await assert.rejects(client.connect(transport));
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await ctx.cleanup();
  }
});

test("answer UX MCP profile exposes only the exact read-only context surface", async () => {
  const ctx = await fixture();
  let connection;
  try {
    const store = new LocalMemoryStore(ctx.dbPath, { denseEmbeddingProvider: null });
    await store.capture({
      tenant_id: "default", project_id: "answer-ux", kind: "decision", lifecycle_state: "active",
      scope_type: "project", scope_key: "answer-ux",
      content: "The internal raw memory body must not be returned by the answer UX profile.",
      summary: "Two reviewers are required before the read-only smoke check.",
      tags: ["approval"], source: "test", source_references: [{ type: "document", ref: "RUNBOOK-SAFE" }],
      external_key: "answer-ux:safe", work_type: "other", actor_type: "principal", actor_id: "test", confidence_score: 0.9
    });
    connection = await connect(ctx.dbPath, { toolProfile: "answer-ux-readonly" });
    const catalog = await connection.client.listTools();
    assert.deepEqual(catalog.tools.map((tool) => tool.name), [
      "orgbrain_context_enrich",
      "orgbrain_domain_context"
    ]);
    await assert.rejects(connection.client.callTool({
      name: "orgbrain_memories_propose",
      arguments: { item: { content: "must not be accepted" } }
    }));
    const enriched = await connection.client.callTool({
      name: "orgbrain_context_enrich",
      arguments: { tenant_id: "default", project_id: "answer-ux", query: "reviewers read-only smoke check" }
    });
    const text = enriched.content[0].text;
    const payload = JSON.parse(text);
    assert.doesNotMatch(text, /memory_id|usage_id|recall_id|candidate_id|\/domain-recalls\//u);
    assert.doesNotMatch(text, /internal raw memory body/u);
    assert.equal(payload.evidence_bundle.evidence[0].summary, "Two reviewers are required before the read-only smoke check.");
    assert.equal(payload.evidence_bundle.evidence[0].source_ref, "RUNBOOK-SAFE");
  } finally {
    if (connection) await close(connection);
    await ctx.cleanup();
  }
});
