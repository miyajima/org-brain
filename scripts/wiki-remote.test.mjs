import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WikiService, setWikiFeature } from "../packages/orgbrain-cli/src/lib/wiki-service.mjs";

const cli = fileURLToPath(new URL("../packages/orgbrain-cli/src/local-memory.mjs", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("a fresh client reads a restored Wiki, uploads originals, and never falls back to local storage", {
  skip: process.platform === "win32" && "the SSH fixture is a Unix executable",
}, async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "wiki-remote-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const side of ["old", "host", "client", "bin"]) await mkdir(join(home, side));
  const config = (side) => join(home, side, "features.json");
  const root = (side) => join(home, side, "wiki");
  for (const side of ["old", "host", "client"]) await setWikiFeature(config(side), true);
  const old = new WikiService({ config: config("old"), root: root("old"), sshTarget: "" });
  await old.request({ op: "init" });
  const source = await old.request({ op: "ingest", name: "original.txt", text: "original\r\n" });
  await old.request({ op: "ingest", name: "original.txt", source_id: source.source_id, text: "second version" });
  const path = "topics/migration.md";
  const page = await old.request({ op: "put", path, content: `# First\n\n[Original](source:${source.source_id}@1)` });
  const updated = await old.request({ op: "put", path, content: `# Current\n\n端末移行の確認\n\n[Original](source:${source.source_id}@1)`, expected_hash: page.hash });
  await old.request({ op: "draft", path, content: "# Draft", expected_hash: updated.hash });
  const backup = join(home, "backup");
  await old.request({ op: "backup", output: backup });

  const host = new WikiService({ config: config("host"), root: root("host"), sshTarget: "" });
  await host.request({ op: "init" });
  await host.request({ op: "restore_backup", from: backup });
  const marker = join(home, "ssh-invoked");
  await writeFile(join(home, "bin", "ssh"), `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (!args.includes('-oStrictHostKeyChecking=yes') || !args.includes('-oBatchMode=yes') || args.at(-1) !== 'orgbrain wiki remote-stdio') process.exit(97);
fs.writeFileSync(process.env.WIKI_TEST_MARKER, args.at(-2));
if (args.at(-2) !== 'wiki-fixture' || process.env.WIKI_TEST_OFFLINE) process.exit(255);
const child = spawnSync(process.execPath, [process.env.WIKI_TEST_CLI, 'wiki', 'remote-stdio'], {
  stdio: 'inherit', env: { ...process.env, ORGBRAIN_FEATURES_FILE: process.env.WIKI_TEST_HOST_CONFIG, ORGBRAIN_WIKI_ROOT: process.env.WIKI_TEST_HOST_ROOT }
});
process.exit(child.status ?? 98);
`, { mode: 0o700 });
  const env = {
    ...process.env, PATH: `${join(home, "bin")}${delimiter}${process.env.PATH}`,
    WIKI_TEST_CLI: cli, WIKI_TEST_HOST_CONFIG: config("host"), WIKI_TEST_HOST_ROOT: root("host"), WIKI_TEST_MARKER: marker,
    ORGBRAIN_FEATURES_FILE: config("client"), ORGBRAIN_WIKI_ROOT: root("client"), ORGBRAIN_WIKI_SSH_TARGET: "wiki-fixture",
  };
  const run = (args, options = {}) => spawnSync(process.execPath, [cli, "wiki", ...args], {
    encoding: "utf8", ...options, env: { ...env, ...options.env },
  });
  const json = (args) => {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.deepEqual(json(["status"]).storage, { mode: "ssh", target: "wiki-fixture" });
  assert.equal(json(["read", path]).content, (await host.request({ op: "read", path })).content);
  assert.ok(json(["search", "端末移行"]).hits.some(hit => hit.kind === "page"));
  assert.deepEqual(json(["history", path]), await host.request({ op: "history", path }));
  assert.equal(json(["drafts"]).drafts.length, 1);
  assert.equal(json(["source-read", "--source-id", source.source_id, "--version", "1"]).hash, hash("original\r\n"));
  assert.equal(json(["source-read", "--source-id", source.source_id, "--version", "2"]).hash, hash("second version"));
  const file = join(home, "large.bin");
  const bytes = Buffer.alloc(12_500_000, 0xab); // Too large for the engine's JSON input when base64 encoded.
  await writeFile(file, bytes);
  const uploaded = json(["ingest", file]);
  assert.equal(uploaded.hash, hash(bytes));
  assert.equal(uploaded.name, "large.bin");
  assert.equal(hash(await readFile(join(root("host"), "objects", uploaded.hash))), uploaded.hash);
  const linked = join(home, "linked.bin");
  await symlink(file, linked);
  assert.match(run(["ingest", linked]).stderr, /source_symlink/);
  const current = json(["read", path]);
  json(["put", path, "--if-match", current.hash, "--content", "# Edited remotely"]);
  assert.match((await host.request({ op: "read", path })).content, /# Edited remotely/);
  assert.notEqual(run(["put", path, "--if-match", current.hash, "--content", "# Stale"]).status, 0);
  assert.match(run(["backup", "--output", join(home, "unexpected")]).stderr, /wiki_remote_host_operation/);
  const failed = run(["put", path, "--content", "# Offline"], { env: { WIKI_TEST_OFFLINE: "1" } });
  assert.notEqual(failed.status, 0);
  await assert.rejects(lstat(root("client")), { code: "ENOENT" });
  assert.equal(await readFile(marker, "utf8"), "wiki-fixture");

  const direct = run(["remote-stdio"], {
    input: `${JSON.stringify({ version: 1, input: { op: "ingest", file } })}\n`,
    env: { ORGBRAIN_FEATURES_FILE: config("host"), ORGBRAIN_WIKI_ROOT: root("host") },
  });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /wiki_remote_path_rejected/);
  const truncated = run(["remote-stdio"], {
    input: `${JSON.stringify({ version: 1, input: { op: "ingest", name: "incomplete.txt" }, upload_size: 8 })}\nshort`,
    env: { ORGBRAIN_FEATURES_FILE: config("host"), ORGBRAIN_WIKI_ROOT: root("host") },
  });
  assert.notEqual(truncated.status, 0);
  assert.match(truncated.stderr, /wiki_remote_upload_size_mismatch/);
  assert.deepEqual((await host.request({ op: "sources" })).sources.map(source => source.name).sort(),
    ["large.bin", "original.txt", "original.txt"]);

  const privateRoot = join(home, "new-host-wiki");
  const init = run(["remote-stdio"], {
    input: `${JSON.stringify({ version: 1, input: { op: "init" } })}\n`,
    env: { ORGBRAIN_FEATURES_FILE: config("host"), ORGBRAIN_WIKI_ROOT: privateRoot },
  });
  assert.equal(init.status, 0, init.stderr);
  assert.equal((await lstat(privateRoot)).mode & 0o777, 0o700);
});
