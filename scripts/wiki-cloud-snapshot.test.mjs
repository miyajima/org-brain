import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { downloadWikiSnapshot, publishWikiSnapshot } from '../packages/orgbrain-cli/src/lib/wiki-cloud-snapshot.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('a cloud snapshot preserves the database and original bytes and rejects a corrupted download', async t => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'wiki-cloud-fixture-')));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const backup = join(folder, 'backup');
  await mkdir(join(backup, 'objects'), { recursive: true });
  const blob = Buffer.from([0, 255, 80, 68, 70]);
  const database = new DatabaseSync(join(backup, 'knowledge.sqlite'));
  database.exec('CREATE TABLE source_versions(hash TEXT NOT NULL)');
  database.prepare('INSERT INTO source_versions VALUES(?)').run(digest(blob));
  database.exec('PRAGMA journal_mode=WAL');
  t.after(() => database.close());
  const db = await readFile(join(backup, 'knowledge.sqlite'));
  database.prepare('INSERT INTO source_versions VALUES(?)').run(digest('uncheckpointed original'));
  const manifest = JSON.stringify({ schema_version: 1, database_hash: digest(db) });
  await writeFile(join(backup, 'manifest.json'), manifest);
  await writeFile(join(backup, 'objects', digest(blob)), blob);

  const data = new Map();
  const send = async (path, { method = 'GET', body, headers } = {}) => {
    if (method === 'PUT') {
      if (path === 'manifest') assert.equal(headers['if-none-match'], '*');
      data.set(path, body);
      return new Response(null, { status: 201, headers: { etag: '"test"' } });
    }
    return data.has(path) ? new Response(data.get(path), { headers: { etag: '"test"' } }) : new Response(null, { status: 404 });
  };
  const receipt = await publishWikiSnapshot(send, backup);
  assert.equal(receipt.etag, '"test"');
  const output = join(folder, 'fresh');
  await downloadWikiSnapshot(send, output);
  assert.deepEqual(await readFile(join(output, 'knowledge.sqlite')), db);
  assert.deepEqual(await readFile(join(output, 'objects', digest(blob))), blob);
  assert.equal(await readFile(join(output, 'manifest.json'), 'utf8'), manifest);
  const cloudManifest = data.get('manifest');
  await writeFile(join(backup, 'objects', digest(blob)), Buffer.alloc(blob.length));
  await assert.rejects(publishWikiSnapshot(send, backup, '"test"'), /wiki_cloud_original_corrupt/);
  assert.equal(data.get('manifest'), cloudManifest);
  const bad = [...data.keys()].find(path => path.startsWith('chunks/'));
  data.set(bad, Buffer.from('corrupted'));
  await assert.rejects(downloadWikiSnapshot(send, join(folder, 'corrupted')), /wiki_cloud_chunk_corrupt/);
  await assert.rejects(readFile(join(folder, 'corrupted', 'knowledge.sqlite')), { code: 'ENOENT' });
});
