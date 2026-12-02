import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./deploy-worker-safe.mjs', import.meta.url));
const previous = randomUUID();
const uploaded = randomUUID();
const other = randomUUID();
const privateValue = 'fixture-private-value';

function version(id) {
  return {
    id,
    resources: {
      script_runtime: {
        compatibility_date: '2026-03-03',
        compatibility_flags: ['nodejs_compat', 'global_fetch_strictly_public'],
        usage_model: 'standard',
      },
      bindings: [
        { name: 'MODE', type: 'plain_text', text: 'off' },
        { name: 'API_KEY', type: 'secret_text', text: privateValue },
        { name: 'DB', type: 'd1', id: 'fixture-db', options: { a: 1, b: 2 } },
      ],
    },
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orgbrain-safe-test-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const app = join(root, 'app with spaces');
  mkdirSync(app);
  const config = join(app, 'production.toml');
  writeFileSync(config, '# Generated comment: wrangler secret put ORGBRAIN_PRIVATE_WIKI_OWNER\nname = "open-brain-api-gateway"\n');
  const bin = join(root, 'wrangler');
  const trace = join(root, 'trace');
  const data = join(root, 'scenario.json');
  const scenario = { before: version(previous), after: version(uploaded) };
  writeFileSync(bin, '#!/usr/bin/env node\n' + mockSource);
  chmodSync(bin, 0o700);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '--quiet');
  return {
    config, scenario, git, app,
    run(...args) {
      writeFileSync(data, JSON.stringify(scenario));
      writeFileSync(trace, '');
      const result = spawnSync(process.execPath, [
        cli, '--app', 'api-gateway', '--config', 'app with spaces/production.toml',
        '--wrangler-bin', './wrangler', ...args,
      ], { cwd: root, env: { ...process.env, WRANGLER_CI_OVERRIDE_NAME: 'other-worker', SAFE_DATA: data, SAFE_TRACE: trace }, encoding: 'utf8' });
      const output = result.stdout + result.stderr;
      const calls = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
      assert.doesNotMatch(output, /fixture-private-value|fixture-db|private\.example/u);
      return { status: result.status, output, calls };
    },
  };
}

const mockSource = String.raw`
const { appendFileSync, readFileSync } = require('node:fs');
const data = JSON.parse(readFileSync(process.env.SAFE_DATA));
const args = process.argv.slice(2);
appendFileSync(process.env.SAFE_TRACE, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const calls = readFileSync(process.env.SAFE_TRACE, 'utf8').trim().split('\n').map(JSON.parse);
const switched = calls.some(call => call.args.slice(0, 2).join(' ') === 'versions deploy');
const checks = calls.filter(call => call.args.slice(0, 2).join(' ') === 'deployments list').length;
const id = data.after.id;
console.error('fixture-private-value https://private.example');
switch (args.slice(0, 2).join(' ')) {
  case 'deployments list': {
    const active = switched && !data.unconfirmed ? id : checks > 1 && data.concurrent ? data.concurrent : data.before.id;
    const versions = data.split && !switched
      ? [{ version_id: active, percentage: 90 }, { version_id: id, percentage: 10 }]
      : [{ version_id: active, percentage: 100 }];
    console.log(JSON.stringify([
      { created_on: '2026-01-01T00:00:00Z', versions: [{ version_id: data.before.id, percentage: 100 }] },
      { created_on: '2026-02-01T00:00:00Z', versions },
    ]));
    break;
  }
  case 'versions view':
    console.log(JSON.stringify(args[2] === data.before.id ? data.before : data.after));
    break;
  case 'versions upload':
    if (data.uploadError) process.exit(1);
    appendFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({
      type: 'version-upload', version: 1, version_id: id,
      worker_name: data.uploadWorker || process.env.WRANGLER_CI_OVERRIDE_NAME, preview_url: 'https://private.example',
    }) + '\n');
    console.log('fixture-private-value');
    break;
  case 'versions deploy':
    console.log('fixture-private-value');
    break;
  default:
    if (!args.includes('--dry-run')) process.exit(2);
    console.log('fixture-private-value');
}
`;

function blocked(result, message) {
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, message);
  assert.equal(result.calls.some(call => call.args.slice(0, 2).join(' ') === 'versions deploy'), false);
}

test('equal versions switch traffic, verify deployment and print rollback from the config directory', t => {
  const f = fixture(t);
  f.scenario.after.resources.bindings.reverse();
  f.scenario.after.resources.bindings[0].options = { b: 2, a: 1 };
  f.scenario.after.resources.script_runtime.compatibility_flags.reverse();
  const result = f.run('--message', 'release label');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, new RegExp('100%.*' + uploaded));
  assert.match(result.output, new RegExp('Rollback: .*' + previous + '@100'));
  assert.deepEqual(result.calls.map(call => call.args[0] === 'deploy' ? 'deploy dry-run' : call.args.slice(0, 2).join(' ')), [
    'deploy dry-run', 'deployments list', 'versions view', 'versions upload', 'versions view',
    'deployments list', 'versions deploy', 'deployments list',
  ]);
  for (const { args, cwd } of result.calls) {
    assert.equal(cwd, f.app);
    assert.equal(args[args.indexOf('--config') + 1], 'production.toml');
    if (args[0] === 'versions' && ['upload', 'deploy'].includes(args[1])) {
      assert.ok(args.includes('--message=release label'));
    }
  }
});

test('plain text needs exact old and new values and cannot use the binding override', t => {
  const f = fixture(t);
  f.scenario.after.resources.bindings[0].text = 'on';
  blocked(f.run(), /plain.text/i);
  blocked(f.run('--allow-var-change', 'MODE=wrong->on'), /plain.text/i);
  blocked(f.run('--allow-var-change', 'MODE=off->wrong'), /plain.text/i);
  blocked(f.run('--allow-binding-change', 'MODE'), /plain.text/i);
  assert.equal(f.run('--allow-var-change', 'MODE=off->on').status, 0);
});

test('resources require binding-specific permission and may never disappear', t => {
  const f = fixture(t);
  f.scenario.after.resources.bindings[2].options.a = 3;
  f.scenario.after.resources.bindings.push({ name: 'NEW', type: 'ai' });
  blocked(f.run('--allow-binding-change', 'DB'), /binding/i);
  assert.equal(f.run('--allow-binding-change', 'DB', '--allow-binding-change', 'NEW').status, 0);
  f.scenario.after.resources.bindings.pop();
  f.scenario.after.resources.bindings.pop();
  blocked(f.run('--allow-binding-change', 'DB'), /missing/i);
});

test('missing or retyped secret fails even with permission', t => {
  const f = fixture(t);
  f.scenario.after.resources.bindings.splice(1, 1);
  blocked(f.run('--allow-binding-change', 'API_KEY'), /secret/i);
  f.scenario.after.resources.bindings.push({ name: 'API_KEY', type: 'plain_text', text: privateValue });
  blocked(f.run('--allow-binding-change', 'API_KEY'), /secret/i);
});

test('runtime differences or ambiguous bindings fail', t => {
  const f = fixture(t);
  for (const [key, value] of [['usage_model', 'other'], ['compatibility_date', '2026-04-01'], ['compatibility_flags', []]]) {
    f.scenario.after = version(uploaded);
    f.scenario.after.resources.script_runtime[key] = value;
    blocked(f.run(), /runtime/i);
  }
  f.scenario.after = version(uploaded);
  f.scenario.after.resources.bindings.push(f.scenario.after.resources.bindings[0]);
  blocked(f.run(), /duplicate/i);
});

test('tracked config fails before running Wrangler unless explicitly allowed', t => {
  const f = fixture(t);
  f.git('add', f.config);
  const result = f.run();
  blocked(result, /tracked/i);
  assert.equal(result.calls.length, 0);
  assert.equal(f.run('--allow-tracked-config', '--dry-run').status, 0);
});

test('plaintext owner including an escaped name fails before Wrangler unless explicitly allowed', t => {
  const f = fixture(t);
  writeFileSync(f.config, 'name = "open-brain-api-gateway"\n[vars]\n"ORGBRAIN_PRIVATE_WIKI_\\u004FWNER" = "' + privateValue + '"\n');
  const result = f.run();
  blocked(result, /wrangler secret put ORGBRAIN_PRIVATE_WIKI_OWNER/i);
  assert.equal(result.calls.length, 0);
  assert.equal(f.run('--allow-plaintext-owner', '--dry-run').status, 0);
});

test('dry-run uploads and checks parity without switching traffic', t => {
  const f = fixture(t);
  const result = f.run('--dry-run');
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /uploaded.*traffic/i);
  assert.ok(result.calls.some(call => call.args.slice(0, 2).join(' ') === 'versions upload'));
  assert.ok(result.calls.some(call => call.args[2] === uploaded && call.args[1] === 'view'));
  assert.ok(!result.calls.some(call => call.args.slice(0, 2).join(' ') === 'versions deploy'));
});

test('split traffic, stale baseline, and concurrent traffic changes fail closed', t => {
  const f = fixture(t);
  f.scenario.split = true;
  blocked(f.run(), /100%/i);
  f.scenario.split = false;
  blocked(f.run('--baseline-version', other), /baseline/i);
  f.scenario.concurrent = other;
  blocked(f.run('--baseline-version', previous), /changed/i);
});

test('Wrangler failure keeps its output private and an unconfirmed promotion prints rollback', t => {
  const f = fixture(t);
  f.scenario.uploadError = true;
  blocked(f.run(), /upload/i);
  f.scenario.uploadError = false;
  f.scenario.unconfirmed = true;
  const result = f.run();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /confirm/i);
  assert.match(result.output, new RegExp('Rollback: .*' + previous + '@100'));
});

test('CI name overrides cannot redirect an upload and an unexpected upload identity blocks promotion', t => {
  const f = fixture(t);
  const wrongApp = f.run('--app', 'retrieval-projector');
  blocked(wrongApp, /name.*match/i);
  assert.equal(wrongApp.calls.length, 0);
  assert.equal(f.run('--dry-run').status, 0);
  f.scenario.uploadWorker = 'other-worker';
  blocked(f.run(), /uploaded version/i);
});

test('a plaintext owner in the active version blocks upload until Secret migration', t => {
  const f = fixture(t);
  const binding = { name: 'ORGBRAIN_PRIVATE_WIKI_OWNER', type: 'plain_text', text: privateValue };
  f.scenario.before.resources.bindings.push(binding);
  f.scenario.after.resources.bindings.push(binding);
  const result = f.run();
  blocked(result, /wrangler secret put ORGBRAIN_PRIVATE_WIKI_OWNER/i);
  assert.ok(!result.calls.some(call => call.args.slice(0, 2).join(' ') === 'versions upload'));
});

test('non-versioned Wrangler settings are refused before they can be patched during promotion or rollback', t => {
  const f = fixture(t);
  const source = readFileSync(f.config, 'utf8');
  for (const setting of [
    'logpush = false',
    '["obser\\u0076ability"]\nenabled = false',
    'tail_consumers = []',
    'streaming_tail_consumers = []',
  ]) {
    writeFileSync(f.config, source + setting + '\n');
    const result = f.run();
    blocked(result, /non-versioned/i);
    assert.equal(result.calls.length, 0);
  }
});
