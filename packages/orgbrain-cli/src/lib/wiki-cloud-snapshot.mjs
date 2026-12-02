import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compose, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createGzip, createGunzip } from 'node:zlib';

const chunkSize = 8 * 1024 * 1024;
const maxChunkCount = 512;
const maxArchiveHeader = 8 * 1024 * 1024;
const maxArchiveBytes = 16 * 1024 ** 3;
const hashPattern = /^[0-9a-f]{64}$/u;
const filePattern = /^(?:knowledge\.sqlite|objects\/[0-9a-f]{64}|manifest\.json)$/u;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function validateInventory(root, names) {
  const originals = new Set([...names].filter(name => name.startsWith('objects/')));
  const source = pathToFileURL(join(root, 'knowledge.sqlite'));
  source.searchParams.set('immutable', '1');
  const database = new DatabaseSync(source.href, { readOnly: true });
  try {
    database.exec('PRAGMA trusted_schema=OFF');
    for (const { hash } of database.prepare('SELECT DISTINCT hash FROM source_versions').iterate()) {
      if (!originals.delete(`objects/${hash}`)) throw new Error('wiki_cloud_original_inventory_mismatch');
    }
    if (originals.size) throw new Error('wiki_cloud_original_inventory_mismatch');
  } finally {
    database.close();
  }
}

function manifestHash(bytes) {
  const backup = JSON.parse(bytes);
  if (backup?.schema_version !== 1 || typeof backup.database_hash !== 'string' || !hashPattern.test(backup.database_hash))
    throw new Error('wiki_cloud_invalid_backup');
  return backup.database_hash;
}

async function archiveFiles(root) {
  if (await realpath(root) !== root || !(await lstat(join(root, 'objects'))).isDirectory()) throw new Error('wiki_cloud_invalid_backup');
  const names = ['knowledge.sqlite', ...(await readdir(join(root, 'objects'))).sort().map(name => `objects/${name}`), 'manifest.json'];
  const files = [];
  let total = 0;
  for (const name of names) {
    if (!filePattern.test(name)) throw new Error('wiki_cloud_invalid_backup');
    const entry = await lstat(join(root, name));
    total += entry.size;
    if (!entry.isFile() || total > maxArchiveBytes || name === 'manifest.json' && entry.size > 65536) throw new Error('wiki_cloud_invalid_backup');
    files.push({ name, size: entry.size });
  }
  return files;
}

async function* archive(root) {
  const files = await archiveFiles(root);
  const nativeManifest = await readFile(join(root, 'manifest.json'));
  const databaseHash = manifestHash(nativeManifest);
  validateInventory(root, files.map(file => file.name));
  const header = Buffer.from(JSON.stringify({ version: 1, files }));
  if (header.length > maxArchiveHeader) throw new Error('wiki_cloud_archive_header_too_large');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  yield size;
  yield header;
  for (const { name, size } of files) {
    if (name === 'manifest.json') {
      if (nativeManifest.length !== size) throw new Error('wiki_cloud_backup_changed');
      yield nativeManifest;
      continue;
    }
    const hash = createHash('sha256');
    let bytesRead = 0;
    for await (const bytes of createReadStream(join(root, name))) {
      hash.update(bytes);
      bytesRead += bytes.length;
      if (bytesRead > size) throw new Error('wiki_cloud_backup_changed');
      yield bytes;
    }
    if (bytesRead !== size) throw new Error('wiki_cloud_backup_changed');
    if (hash.digest('hex') !== (name === 'knowledge.sqlite' ? databaseHash : name.slice('objects/'.length))) {
      throw new Error(name === 'knowledge.sqlite' ? 'wiki_cloud_database_corrupt' : 'wiki_cloud_original_corrupt');
    }
  }
}

async function* splitChunks(stream) {
  let buffer = Buffer.allocUnsafe(chunkSize);
  let offset = 0;
  for await (const bytes of stream) {
    for (let start = 0; start < bytes.length;) {
      const length = bytes.copy(buffer, offset, start, start + chunkSize - offset);
      start += length;
      offset += length;
      if (offset === chunkSize) {
        yield buffer;
        buffer = Buffer.allocUnsafe(chunkSize);
        offset = 0;
      }
    }
  }
  if (offset) yield buffer.subarray(0, offset);
}

async function requireResponse(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`wiki_cloud_http_${response.status}`);
  }
  return response;
}

export async function cloudWikiStatus(send) {
  const response = await send('manifest');
  if (response.status === 404) return { exists: false };
  await requireResponse(response);
  const value = await response.json();
  if (value?.version !== 1 || !Array.isArray(value.chunks) || !value.chunks.length || value.chunks.length > maxChunkCount ||
      value.chunks.some(chunk => typeof chunk?.hash !== 'string' || !hashPattern.test(chunk.hash) ||
        !Number.isSafeInteger(chunk.size) || chunk.size < 1 || chunk.size > 16 * 1024 * 1024))
    throw new Error('wiki_cloud_invalid_manifest');
  return { exists: true, etag: response.headers.get('etag'), chunks: value.chunks };
}

export async function publishWikiSnapshot(send, root, expectedEtag) {
  const current = await cloudWikiStatus(send);
  if (current.exists ? !expectedEtag || current.etag !== expectedEtag : expectedEtag !== undefined)
    throw new Error('wiki_cloud_snapshot_changed');
  const chunks = [];
  const compressed = compose(Readable.from(archive(root)), createGzip({ level: 3 }));
  for await (const bytes of splitChunks(compressed)) {
    if (chunks.length === maxChunkCount) throw new Error('wiki_cloud_snapshot_too_large');
    const hash = digest(bytes);
    const path = `chunks/${hash}`;
    const existing = await send(path, { method: 'HEAD' });
    if (existing.status === 404) await requireResponse(await send(path, { method: 'PUT', body: bytes }));
    else await requireResponse(existing);
    chunks.push({ hash, size: bytes.length });
  }
  const response = await requireResponse(await send('manifest', { method: 'PUT',
    headers: expectedEtag ? { 'if-match': expectedEtag } : { 'if-none-match': '*' }, body: JSON.stringify({ version: 1, chunks }) }));
  return { etag: response.headers.get('etag'), chunks: chunks.length, bytes: chunks.reduce((sum, chunk) => sum + chunk.size, 0) };
}

async function* downloadChunks(send, chunks) {
  for (const chunk of chunks) {
    const response = await requireResponse(await send(`chunks/${chunk.hash}`));
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== chunk.size || digest(bytes) !== chunk.hash) throw new Error('wiki_cloud_chunk_corrupt');
    yield bytes;
  }
}

async function extractArchive(stream, output) {
  const pieces = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function* take(size) {
    while (size > 0) {
      if (!pending.length) {
        const next = await pieces.next();
        if (next.done) throw new Error('wiki_cloud_archive_truncated');
        pending = next.value;
      }
      const length = Math.min(size, pending.length);
      const bytes = pending.subarray(0, length);
      pending = pending.subarray(length);
      size -= length;
      yield bytes;
    }
  }
  async function buffer(size) {
    const parts = [];
    for await (const bytes of take(size)) parts.push(bytes);
    return Buffer.concat(parts);
  }

  const size = (await buffer(4)).readUInt32BE(0);
  if (!size || size > maxArchiveHeader) throw new Error('wiki_cloud_invalid_archive');
  const header = JSON.parse((await buffer(size)).toString('utf8'));
  if (header?.version !== 1 || !Array.isArray(header.files) || header.files[0]?.name !== 'knowledge.sqlite' || header.files.at(-1)?.name !== 'manifest.json')
    throw new Error('wiki_cloud_invalid_archive');
  const names = new Set();
  let total = 0;
  for (const entry of header.files) {
    if (typeof entry?.name !== 'string' || !filePattern.test(entry.name) || names.has(entry.name) || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        entry.name === 'manifest.json' && entry.size > 65536) throw new Error('wiki_cloud_invalid_archive');
    names.add(entry.name);
    total += entry.size;
    if (total > maxArchiveBytes) throw new Error('wiki_cloud_invalid_archive');
  }

  let databaseHash;
  for (const { name, size } of header.files) {
    const hash = createHash('sha256');
    async function* fileBytes() {
      for await (const bytes of take(size)) {
        hash.update(bytes);
        yield bytes;
      }
    }
    await pipeline(Readable.from(fileBytes()), createWriteStream(join(output, name), { mode: 0o600, flags: 'wx' }));
    const sha = hash.digest('hex');
    if (name === 'knowledge.sqlite') databaseHash = sha;
    if (name.startsWith('objects/') && name !== `objects/${sha}`) throw new Error('wiki_cloud_original_corrupt');
  }
  if (pending.length || !(await pieces.next()).done) throw new Error('wiki_cloud_archive_extra_data');
  if (databaseHash !== manifestHash(await readFile(join(output, 'manifest.json'), 'utf8'))) throw new Error('wiki_cloud_database_corrupt');
  validateInventory(output, names);
  return names.size - 2;
}

export async function downloadWikiSnapshot(send, output) {
  const status = await cloudWikiStatus(send);
  if (!status.exists) throw new Error('wiki_cloud_snapshot_missing');
  await mkdir(output, { mode: 0o700 });
  let stream;
  try {
    await mkdir(join(output, 'objects'), { mode: 0o700 });
    stream = compose(Readable.from(downloadChunks(send, status.chunks)), createGunzip());
    const originals = await extractArchive(stream, output);
    return { output, etag: status.etag, originals };
  } catch (error) {
    stream?.destroy();
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}
