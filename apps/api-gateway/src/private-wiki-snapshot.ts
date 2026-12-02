const snapshotPath = '/mcp/private-wiki/';
const chunkLimit = 16 * 1024 * 1024;
const chunkCountLimit = 512;
const hashPattern = /^[0-9a-f]{64}$/u;
const privateHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };

type Chunk = { hash: string; size: number };
type Manifest = { version: 1; chunks: Chunk[] };
type Identity = { tenantId: string; principal: string; scopes: readonly string[]; projectId?: string };

async function sha256(bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function failure(error: string, status: number) {
  return Response.json({ error }, { status, headers: privateHeaders });
}

async function boundedBody(request: Request, maxBytes: number) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  try {
    let size = 0;
    const parts: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      data.set(part, offset);
      offset += part.byteLength;
    }
    return data;
  } finally {
    reader.releaseLock();
  }
}

function parseManifest(bytes: Uint8Array): Manifest | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value?.version !== 1 || !Array.isArray(value.chunks) || value.chunks.length < 1 || value.chunks.length > chunkCountLimit)
      return null;
    const chunks: Chunk[] = [];
    for (const chunk of value.chunks) {
      if (typeof chunk?.hash !== 'string' || !hashPattern.test(chunk.hash) || !Number.isSafeInteger(chunk.size) || chunk.size < 1 || chunk.size > chunkLimit)
        return null;
      chunks.push({ hash: chunk.hash, size: chunk.size });
    }
    return { version: 1, chunks };
  } catch {
    return null;
  }
}

export async function handlePrivateWikiSnapshot(request: Request, bucket: R2Bucket, identity: Identity, allowedOwner?: string) {
  const method = request.method;
  if (!['GET', 'HEAD', 'PUT'].includes(method)) return failure('method_not_allowed', 405);
  if (identity.projectId || !identity.scopes.includes('orgbrain:read') || method === 'PUT' && !identity.scopes.includes('orgbrain:write'))
    return failure('forbidden', 403);
  const path = new URL(request.url).pathname.slice(snapshotPath.length);
  const owner = await sha256(new TextEncoder().encode(JSON.stringify([identity.tenantId, identity.principal])));
  if (allowedOwner && owner !== allowedOwner) return failure('forbidden', 403);
  const prefix = `private-wiki/v1/${owner}`;
  const manifest = path === 'manifest';
  const chunk = path.startsWith('chunks/') ? path.slice('chunks/'.length) : '';
  if (!manifest && !hashPattern.test(chunk)) return failure('not_found', 404);
  const key = manifest ? `${prefix}/manifest` : `${prefix}/chunks/${chunk}`;

  if (method === 'HEAD') {
    const entry = await bucket.head(key);
    return new Response(null, { status: entry ? 200 : 404, headers: privateHeaders });
  }
  if (method === 'GET') {
    const entry = await bucket.get(key);
    return entry ? new Response(entry.body, { headers: { ...privateHeaders, etag: entry.httpEtag, 'content-type': manifest ? 'application/json' : 'application/octet-stream' } }) : failure('not_found', 404);
  }

  const bytes = await boundedBody(request, manifest ? 65536 : chunkLimit);
  if (!bytes?.length) return failure('invalid_body', 400);
  if (!manifest) {
    if (await sha256(bytes) !== chunk) return failure('invalid_chunk_hash', 400);
    await bucket.put(key, bytes);
    return new Response(null, { status: 201, headers: privateHeaders });
  }
  const condition = new Headers();
  const match = request.headers.get('if-match');
  const create = request.headers.get('if-none-match');
  if (match && /^"[0-9a-zA-Z-]+"$/u.test(match) && !create) condition.set('if-match', match);
  else if (!match && create === '*') condition.set('if-none-match', '*');
  else return failure('manifest_precondition_required', 428);

  const snapshot = parseManifest(bytes);
  if (!snapshot) return failure('invalid_manifest', 400);
  for (let offset = 0; offset < snapshot.chunks.length; offset += 16) {
    const entries = await Promise.all(snapshot.chunks.slice(offset, offset + 16).map(async chunk =>
      (await bucket.head(`${prefix}/chunks/${chunk.hash}`))?.size === chunk.size));
    if (entries.some(valid => !valid)) return failure('missing_chunk', 409);
  }
  const saved = await bucket.put(key, JSON.stringify(snapshot), { onlyIf: condition });
  return saved ? new Response(null, { status: 201, headers: { ...privateHeaders, etag: saved.httpEtag } }) : failure('snapshot_changed', 412);
}
