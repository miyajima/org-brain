import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('..', import.meta.url));
const owner = 'ORGBRAIN_PRIVATE_WIKI_OWNER';
const versionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const workerNamePattern = /^[a-z0-9][a-z0-9-]*$/u;
const ownerMigration = 'Run wrangler secret put ORGBRAIN_PRIVATE_WIKI_OWNER before using this deployment flow.';

const usage = `Usage: node scripts/deploy-worker-safe.mjs --app <api-gateway|retrieval-projector|worker-name> --config <production.toml>
  --allow-var-change <KEY=OLD->NEW>   Permit that exact plain_text value change (repeatable)
  --allow-binding-change <NAME>       Permit a named binding addition or change (repeatable)
  --allow-tracked-config              Permit a Git-tracked TOML config
  --allow-plaintext-owner             Permit a plaintext ORGBRAIN_PRIVATE_WIKI_OWNER binding
  --baseline-version <UUID>           Require this version to be serving 100% of traffic
  --dry-run                           Build, upload a version and check parity without switching traffic
  --message <text>                     Set the upload and deployment message
  --wrangler-bin <path>                Override the workspace Wrangler executable
  --help                              Show this help
Paths are relative to the caller. Wrangler runs in the config directory using the top-level Worker.
`;

class SafeError extends Error {}

function options() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        app: { type: 'string' },
        config: { type: 'string' },
        'allow-var-change': { type: 'string', multiple: true, default: [] },
        'allow-binding-change': { type: 'string', multiple: true, default: [] },
        'allow-tracked-config': { type: 'boolean' },
        'allow-plaintext-owner': { type: 'boolean' },
        'baseline-version': { type: 'string' },
        'dry-run': { type: 'boolean' },
        message: { type: 'string' },
        'wrangler-bin': { type: 'string' },
        help: { type: 'boolean' },
      },
    }));
  } catch {
    throw new SafeError('Invalid arguments. See --help.');
  }
  if (values.help) return values;
  if (!workerNamePattern.test(values.app ?? '') || !values.config) {
    throw new SafeError('A valid --app and a TOML --config are required. See --help.');
  }
  if (values['baseline-version'] !== undefined && !versionIdPattern.test(values['baseline-version'])) {
    throw new SafeError('Invalid --baseline-version UUID.');
  }
  values.varChanges = new Map();
  for (const entry of values['allow-var-change']) {
    const match = /^([A-Za-z_][\w]*)=([\s\S]*?)->([\s\S]*)$/u.exec(entry);
    if (!match || match[3].includes('->') || values.varChanges.has(match[1])) {
      throw new SafeError('Use --allow-var-change KEY=OLD->NEW once per key, with one -> separator.');
    }
    values.varChanges.set(match[1], { before: match[2], after: match[3] });
  }
  values.bindingChanges = new Set(values['allow-binding-change']);
  return values;
}

function guardTracked(path) {
  const env = { ...process.env, LC_ALL: 'C' };
  // Scope Git to this checkout even when called from a hook or another worktree.
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  const result = spawnSync('git', ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', basename(path)], {
    cwd: dirname(path), env, encoding: 'utf8',
  });
  if (result.status === 128 && /^fatal: not a git repository\b/u.test(result.stderr)) return;
  if (result.status !== 0) throw new SafeError('Could not verify Git tracking for the config.');
  if (result.stdout) {
    throw new SafeError('Git-tracked config refused. Use an ignored wrangler.production.local.toml.');
  }
}

function readConfig(args) {
  const requested = resolve(args.config);
  const path = realpathSync(requested);
  if (extname(path) !== '.toml') throw new SafeError('Use a Wrangler TOML config.');
  if (!args['allow-tracked-config']) {
    guardTracked(requested);
    if (requested !== path) guardTracked(path);
  }
  const source = readFileSync(path, 'utf8');
  const settings = source.replace(/^\s*#[^\n]*/gmu, '');
  // Treat any active use of the owner name as sensitive, including quoted TOML
  // keys and unsafe binding declarations. Instructions can use comment lines.
  const decoded = settings
    .replace(/\\[ \t]*\r?\n\s*/gu, '')
    .replace(/\\(?:u00([0-7][0-9a-f])|U000000([0-7][0-9a-f]))/giu,
      (_, short, long) => String.fromCharCode(Number.parseInt(short ?? long, 16)));
  // Wrangler patches these script settings after switching a version's traffic.
  // They are outside version parity and would not be restored by version rollback.
  const unversioned = /(?:^|[\[{.,])\s*["']?(?:logpush|observability|tail_consumers|streaming_tail_consumers)["']?\s*(?=[.=\]])/mu;
  if (unversioned.test(decoded)) {
    throw new SafeError('Non-versioned script settings are not supported by this deployment flow.');
  }
  if (!args['allow-plaintext-owner'] && decoded.includes(owner)) {
    throw new SafeError('Possible plaintext owner binding in config. ' + ownerMigration);
  }

  // The deployment templates declare an ordinary top-level name before tables.
  const topLevel = settings.split(/^\s*\[/mu, 1)[0];
  const names = [...topLevel.matchAll(/^[ \t]*name[ \t]*=[ \t]*(?:"([a-z0-9-]+)"|'([a-z0-9-]+)')[ \t]*(?:#.*)?\r?$/gmu)];
  const name = names[0]?.[1] ?? names[0]?.[2];
  const expected = new Map([
    ['api-gateway', 'open-brain-api-gateway'],
    ['retrieval-projector', 'orgbrain-retrieval-projector'],
  ]).get(args.app) ?? args.app;
  if (names.length !== 1 || name !== expected) {
    throw new SafeError('The top-level Wrangler name must match --app.');
  }
  return { path, source, name };
}

function wranglerBin(args, config) {
  const candidates = args['wrangler-bin'] !== undefined ? [resolve(args['wrangler-bin'])] : [
    join(dirname(config.path), 'node_modules/.bin/wrangler'),
    join(root, 'apps', args.app, 'node_modules/.bin/wrangler'),
    join(root, 'node_modules/.bin/wrangler'),
  ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next workspace location.
    }
  }
  throw new SafeError('Wrangler executable unavailable. Install workspace dependencies or use --wrangler-bin.');
}

function parseJson(source, label) {
  try {
    return JSON.parse(source);
  } catch {
    throw new SafeError('Invalid Wrangler JSON during ' + label + '.');
  }
}

function currentVersion(run) {
  const deployments = parseJson(run('deployments list', ['deployments', 'list', '--json']), 'deployments list');
  if (!Array.isArray(deployments) || !deployments.length ||
      deployments.some(entry => typeof entry?.created_on !== 'string' || !Number.isFinite(Date.parse(entry.created_on)))) {
    throw new SafeError('Could not identify the current deployment.');
  }
  const [latest, prior] = deployments.sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  if (prior && Date.parse(latest.created_on) === Date.parse(prior.created_on)) {
    throw new SafeError('Could not identify the current deployment unambiguously.');
  }
  const versions = latest.versions;
  if (!Array.isArray(versions) || versions.length !== 1 ||
      versions[0]?.percentage !== 100 || typeof versions[0].version_id !== 'string' ||
      !versionIdPattern.test(versions[0].version_id)) {
    throw new SafeError('The latest deployment must serve a single version at 100%.');
  }
  return versions[0].version_id;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function viewVersion(run, id, args) {
  const result = parseJson(run('versions view', ['versions', 'view', id, '--json']), 'versions view');
  const resources = result?.resources;
  const runtime = resources?.script_runtime;
  if (result?.id !== id || !runtime || typeof runtime.compatibility_date !== 'string' ||
      (runtime.compatibility_flags !== undefined && (!Array.isArray(runtime.compatibility_flags) ||
        runtime.compatibility_flags.some(flag => typeof flag !== 'string'))) ||
      !Array.isArray(resources.bindings)) {
    throw new SafeError('Wrangler returned incomplete or mismatched version resources.');
  }
  const bindings = new Map();
  for (const binding of resources.bindings) {
    if (typeof binding?.name !== 'string' || !binding.name || typeof binding.type !== 'string' || !binding.type ||
        (binding.type === 'plain_text' && typeof binding.text !== 'string')) {
      throw new SafeError('Wrangler returned an invalid binding.');
    }
    if (bindings.has(binding.name)) throw new SafeError('Wrangler returned a duplicate binding name.');
    if (!args['allow-plaintext-owner'] && binding.name === owner && binding.type !== 'secret_text') {
      throw new SafeError('Owner binding must be a Worker Secret. ' + ownerMigration);
    }
    bindings.set(binding.name, binding);
  }
  return {
    runtime: { ...runtime, compatibility_flags: [...(runtime.compatibility_flags ?? [])].sort() },
    bindings,
  };
}

function verifyParity(before, after, args) {
  if (hash(before.runtime) !== hash(after.runtime)) {
    throw new SafeError('Worker script runtime changed.');
  }
  for (const [name, oldBinding] of before.bindings) {
    const newBinding = after.bindings.get(name);
    if (!newBinding) {
      throw new SafeError(oldBinding.type === 'secret_text' ? 'A Worker secret is missing.' : 'A binding is missing.');
    }
    if (hash(oldBinding) === hash(newBinding)) continue;
    if (oldBinding.type === 'secret_text' || newBinding.type === 'secret_text') {
      throw new SafeError('A Worker secret binding changed.');
    }
    if (oldBinding.type === 'plain_text' || newBinding.type === 'plain_text') {
      const allowed = args.varChanges.get(name);
      const expected = { ...oldBinding, text: allowed?.after };
      if (oldBinding.type !== 'plain_text' || newBinding.type !== 'plain_text' ||
          allowed?.before !== oldBinding.text || hash(expected) !== hash(newBinding)) {
        throw new SafeError('A plain_text variable changed without an exact allowance.');
      }
    } else if (!args.bindingChanges.has(name)) {
      throw new SafeError('A binding changed without an explicit allowance.');
    }
  }
  for (const [name, binding] of after.bindings) {
    if (before.bindings.has(name)) continue;
    if (binding.type === 'plain_text') throw new SafeError('A new plain_text variable has no baseline value.');
    if (!args.bindingChanges.has(name)) throw new SafeError('A new binding requires an explicit allowance.');
  }
}

function uploadedVersion(path, previous, workerName) {
  const output = readFileSync(path, 'utf8').split(/\r?\n/u).filter(Boolean)
    .map(line => parseJson(line, 'versions upload'))
    .filter(item => item?.type === 'version-upload');
  const id = output[0]?.version_id;
  if (output.length !== 1 || output[0].version !== 1 || output[0].worker_name !== workerName ||
      typeof id !== 'string' || !versionIdPattern.test(id) || id === previous) {
    throw new SafeError('Could not identify the newly uploaded version.');
  }
  return id;
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function deploy(args, config, bin, scratch) {
  const cwd = dirname(config.path);
  const filename = basename(config.path);
  const configArgs = ['--config', filename.startsWith('-') ? './' + filename : filename, '--env=', '--name', config.name];
  const output = join(scratch, 'upload.jsonl');
  const message = args.message === undefined ? [] : ['--message=' + args.message];
  const env = {
    ...process.env,
    // Wrangler's Workers Builds name override takes precedence over --name on upload.
    WRANGLER_CI_OVERRIDE_NAME: config.name,
    WRANGLER_LOG_PATH: join(scratch, 'wrangler.log'),
    WRANGLER_OUTPUT_FILE_DIRECTORY: '',
    WRANGLER_OUTPUT_FILE_PATH: '',
    WRANGLER_SEND_METRICS: 'false',
  };
  const noProvision = ['--experimental-provision=false', '--experimental-auto-create=false'];

  function run(label, command) {
    if (readFileSync(config.path, 'utf8') !== config.source) {
      throw new SafeError('The Wrangler config changed during deployment.');
    }
    // Never stream or include Wrangler output in errors. It can contain values,
    // resource identifiers and preview URLs, even during local build checks.
    const child = spawnSync(bin, [...command, ...configArgs], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
      env: label === 'versions upload' ? { ...env, WRANGLER_OUTPUT_FILE_PATH: output } : env,
    });
    if (child.status !== 0 || child.error) throw new SafeError('Wrangler failed during ' + label + '.');
    return child.stdout;
  }

  run('build dry-run', ['deploy', '--dry-run', '--outdir', join(scratch, 'build'), ...noProvision]);
  const previous = currentVersion(run);
  if (args['baseline-version'] !== undefined && args['baseline-version'] !== previous) {
    throw new SafeError('The supplied baseline version is not the current 100% deployment.');
  }
  const before = viewVersion(run, previous, args);
  run('versions upload', ['versions', 'upload', ...noProvision, ...message]);
  const candidate = uploadedVersion(output, previous, config.name);
  verifyParity(before, viewVersion(run, candidate, args), args);
  if (currentVersion(run) !== previous) throw new SafeError('The active version changed during verification.');
  if (args['dry-run']) {
    console.log('Parity passed. Version ' + candidate + ' uploaded without switching traffic.');
    return;
  }

  const rollback = [bin, 'versions', 'deploy', previous + '@100', '--yes', ...configArgs];
  console.log('Rollback: (cd ' + shellQuote(cwd) + ' && ' + rollback.map(shellQuote).join(' ') + ')');
  run('versions deploy; check current traffic before rollback', ['versions', 'deploy', candidate + '@100', '--yes', ...message]);
  if (currentVersion(run) !== candidate) throw new SafeError('Could not confirm the new version at 100%. Check current traffic before rollback.');
  console.log('Deployments list confirmed 100% traffic for version ' + candidate + '.');
}

try {
  const args = options();
  if (args.help) {
    process.stdout.write(usage);
  } else {
    const config = readConfig(args);
    const bin = wranglerBin(args, config);
    const scratch = mkdtempSync(join(tmpdir(), 'orgbrain-deploy-'));
    try {
      deploy(args, config, bin, scratch);
    } finally {
      rmSync(scratch, { force: true, recursive: true });
    }
  }
} catch (error) {
  console.error(error instanceof SafeError ? error.message : 'Safe deployment stopped because a local operation failed.');
  process.exitCode = 1;
}
