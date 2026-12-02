import { describe, expect, it, vi } from "vitest";
import { runBackfill } from "./backfill-retrieval-projection.mjs";

const args = ["--base-url", "https://example.test", "--tenant", "test-tenant", "--project", "test-project", "--delay-ms", "0"];
const env = { ORGBRAIN_API_KEY: "synthetic-secret" };
const ok = (data) => Response.json({ ok: true, data });
const status = () => ok({ retrieval: { v4_repair_backfill_supported: true } });

describe("retrieval projection backfill CLI", () => {
  it("defaults to GET status only", async () => {
    const fetch = vi.fn(async () => ok({ tenant_id: "test-tenant" }));
    await runBackfill(args, { env, fetch, log: vi.fn() });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, request] = fetch.mock.calls[0];
    expect(String(url)).toBe("https://example.test/v1/ops/status?tenant_id=test-tenant");
    expect(request).toMatchObject({ method: "GET", redirect: "error" });
  });

  it("passes cursors and stops at the batch limit", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(ok({ done: false, next_cursor: "next", processed_memories: 50 }))
      .mockResolvedValueOnce(ok({ done: false, next_cursor: "remaining", processed_memories: 50 }));
    const result = await runBackfill([...args, "--execute", "--cursor", "initial", "--limit", "50", "--max-batches", "2"], {
      env, fetch, log: vi.fn()
    });
    const posts = fetch.mock.calls.slice(1).map(([url, req]) => {
      expect(String(url)).toBe("https://example.test/v1/retrieval-index/v4/backfill");
      expect(req.method).toBe("POST");
      expect(new Headers(req.headers).get("x-api-key")).toBe(env.ORGBRAIN_API_KEY);
      return JSON.parse(req.body);
    });
    expect(posts).toEqual(["initial", "next"].map((cursor) => ({
      tenant_id: "test-tenant", project_id: "test-project", cursor, limit: 50, repair_only: true
    })));
    expect(result).toMatchObject({ batches: 2, nextCursor: "remaining", done: false });
  });

  it("begins a repair at the start unless a cursor is supplied and stops at done", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(ok({ done: true, next_cursor: "last", processed_memories: 1 }));
    await runBackfill([...args, "--execute"], { env, fetch, log: vi.fn() });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1][1].body).cursor).toBe("");
  });

  it("stops after an HTTP error and emits no response details or secrets", async () => {
    const log = vi.fn();
    const fetch = vi.fn()
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(new Response(env.ORGBRAIN_API_KEY, { status: 502 }));
    await expect(runBackfill([...args, "--execute"], { env, fetch, log })).rejects.toThrow(/^Backfill returned HTTP 502$/);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain(env.ORGBRAIN_API_KEY);
  });

  it("refuses to post to an older gateway", async () => {
    const fetch = vi.fn(async () => ok({ retrieval: {} }));
    await expect(runBackfill([...args, "--execute"], { env, fetch, log: vi.fn() }))
      .rejects.toThrow("did not advertise targeted v4 backfill support");
    expect(fetch).toHaveBeenCalledOnce();
  });
});
