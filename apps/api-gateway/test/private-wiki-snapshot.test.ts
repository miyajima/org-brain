import { describe, expect, it } from 'vitest';
import { handlePrivateWikiSnapshot } from '../src/private-wiki-snapshot';

function fixture() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  let version = 0;
  const bucket = {
    async head(key: string) {
      const entry = objects.get(key);
      return entry && { size: entry.bytes.length, etag: entry.etag };
    },
    async get(key: string) {
      const entry = objects.get(key);
      return entry && { body: entry.bytes, httpEtag: `"${entry.etag}"` };
    },
    async put(key: string, value: ArrayBuffer | string, options: { onlyIf?: Headers } = {}) {
      const current = objects.get(key);
      const match = options.onlyIf?.get('if-match');
      const create = options.onlyIf?.get('if-none-match') === '*';
      if (match && `"${current?.etag}"` !== match || create && current) return null;
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value);
      const etag = String(++version);
      objects.set(key, { bytes, etag });
      return { httpEtag: `"${etag}"` };
    }
  } as unknown as R2Bucket;
  const call = (path: string, init?: RequestInit, principal = 'person-a', scopes = ['orgbrain:read', 'orgbrain:write'], allowedOwner?: string) =>
    handlePrivateWikiSnapshot(new Request(`https://example.com/mcp/private-wiki/${path}`, init), bucket, { tenantId: 'tenant-a', principal, scopes }, allowedOwner);
  return { call };
}

describe('private Wiki snapshot', () => {
  it('publishes only complete verified chunks, isolates owners and protects concurrent updates', async () => {
    const { call } = fixture();
    const bytes = new TextEncoder().encode('hello');
    const hash = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
    const init = { method: 'PUT', body: JSON.stringify({ version: 1, chunks: [{ hash, size: bytes.length }] }), headers: { 'if-none-match': '*' } };
    expect((await call('manifest', init)).status).toBe(409);
    expect((await call(`chunks/${hash}`, { method: 'PUT', body: 'wrong' })).status).toBe(400);
    expect((await call(`chunks/${hash}`, { method: 'PUT', body: bytes })).status).toBe(201);
    expect((await call('manifest', init)).status).toBe(201);
    expect((await call('manifest', init)).status).toBe(412);
    expect((await call('manifest', { ...init, headers: { 'if-match': '"stale"' } })).status).toBe(412);
    const manifest = await call('manifest');
    expect(manifest.headers.get('etag')).toMatch(/^"\w+"$/);
    expect(await manifest.json()).toEqual(JSON.parse(init.body));
    expect(await (await call(`chunks/${hash}`)).text()).toBe('hello');
    expect((await call('manifest', undefined, 'person-b')).status).toBe(404);
    expect((await call(`chunks/${hash}`, undefined, 'person-b')).status).toBe(404);
    expect((await call('manifest', undefined, 'person-a', undefined, '0'.repeat(64))).status).toBe(403);
    expect((await call('manifest', init, 'person-a', ['orgbrain:read'])).status).toBe(403);
  });
});
