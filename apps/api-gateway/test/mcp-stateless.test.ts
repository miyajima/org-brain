import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { handleOrgBrainMcpRequest, mountMcp } from "../src/mcp";
import type { McpAuthResult } from "../src/mcp-security";
import type { Env } from "../src/types";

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

function modernRequest(method: string, id: number) {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "cf-access-client-id": "token-1",
      "cf-access-client-secret": "secret-1",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: { _meta: MODERN_META }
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

    const tools = await app.fetch(modernRequest("tools/list", 2), env, ctx);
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
