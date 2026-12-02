#!/usr/bin/env node

import { memorySearchDelivery } from "./lib/working-llm-candidates.mjs";
import { createServer } from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { projectIdFromDirectoryName } from "./lib/workspace-config.mjs";
import { homedir } from "node:os";
import { CLI_BUILD_INFO } from "./build-info.mjs";
import { loadBundledJudgmentSettings } from "./lib/jev-runtime-settings.mjs";
import { resolveMemoryMode } from './lib/memory-mode.mjs';
import {
  DEFAULT_LOCAL_DB,
  LocalMemoryStore,
  MEMORY_SCHEMA_VERSION
} from "./lib/local-memory-store.mjs";
import {
  applyPortableImport,
  exportPortableArchive,
  ingestLocalMetricSnapshot,
  installLocalDomainPack,
  listLocalDomainPacks,
  planPortableImport,
  previewLocalDomainRecall,
  promoteCloudAuthority,
  recordLocalDomainRecallFeedback
} from "./lib/local-domain-recall.mjs";

function printHelp() {
  console.log(`OrgBrain local-first memory CLI

Usage:
  orgbrain version [--json]
  orgbrain init [--db <path>]
  orgbrain doctor [--db <path>] [--root <checkout>]
  orgbrain workspace resolve [--root <checkout>]
  orgbrain project-index draft --project-id <id> [--root <checkout>]
  orgbrain task checkpoint save --task-id <id> --input - [--db <path>]
  orgbrain task checkpoint resume --task-id <id> [--db <path>]
  orgbrain task checkpoint inspect|stats --task-id <id> [--db <path>]
  orgbrain task checkpoint report --task-id <id> --input - [--db <path>]
  orgbrain task checkpoint propose-lesson --task-id <id> --input - [--db <path>]
  orgbrain feature llm-wiki enable|disable|status
  orgbrain wiki init|pages|sources|drafts|diagnose
  orgbrain wiki read|put|patch|links|history|delete <path> [--input <file>] [--if-match <hash>]
  orgbrain wiki search <query> [--mode lexical|hybrid] [--scope wiki|sources|all]
    [--match-mode phrase|all|any] [--project-id <id>] [--page-id <id>] [--source-id <id>]
    [--path-prefix <prefix>] [--heading <text>] [--since <RFC3339>] [--until <RFC3339>] [--per-owner-limit 1..20]
  orgbrain wiki source-read --source-id <id> [--version <n>] [--section <heading> | --query <terms>]
  orgbrain wiki capture <path> --input <report-file> --summary-input <summary-file> [--origin-session-id <id> --origin-turn-id <id> --recorded-at <RFC3339>]
  orgbrain wiki capture-audit --input <report-file> --summary-input <summary-file>
  orgbrain wiki recall <terms> [--targets-json <event/experiment-targets>] [--excerpt-mode passages|full] [--passage-chars <128..4000>] [--context-mode focused|broad] [--session-file <Codex-jsonl> --workspace <exact-cwd>] [--session-policy missing_terms|always]
    [--match-mode phrase|all|any] [--context-lines 0..20] [--start-line <n>] [--end-line <n>] [--max-chars <n>]
  orgbrain wiki ingest <file> [--source-id <id>]
  orgbrain wiki ingest --url <public-https-url>
  orgbrain wiki ingest-folder <folder> [--dry-run]
  orgbrain wiki catalog [--folder-id <id>] [--offset <n>] [--limit <n>]
  orgbrain wiki migrate|restore-backup --from <path>
  orgbrain wiki export|backup --output <new-directory>
  orgbrain wiki reindex-embeddings
  orgbrain memory capture [--content <text>] [--summary <text>] [--project-id <id>] [--business-category-id <id>] [--work-type implementation|review|debug|proposal|support|research|operations|other] [--tag <tag>]
  orgbrain memory search <query> [--tenant-id <id>] [--project-id <id>] [--business-category-id <id>] [--work-type <type>] [--search-mode memories|hybrid_v3|hybrid_v4] [--limit <n>]
  orgbrain memory get <memory-id> --expected-version <n> [--tenant-id <id>] [--principal-id <id>] [--project-id <id>] [--business-category-id <id>] [--work-type <type>]
  orgbrain memory wiki assess --project-id <id> [--page wiki/topics/page.md] [--vault <path>] [--changed-since <ISO-8601>] [--limit <n>] [--json]
  orgbrain memory revise <memory-id> [--content <text>] [--summary <text>] [--tag <tag>]
  orgbrain memory suppress <memory-id> --reason <text>
  orgbrain memory prune-transient [--tenant-id <id>] [--project-id <id>] [--apply]
  orgbrain memory retention [--project-id <id>] [--enable --expected-plan-hash <hash> | --pause | --keep <memory-id> | --observe]
  orgbrain memory delete <memory-id>
  orgbrain memory list [--tenant-id <id>] [--project-id <id>] [--limit <n>]
  orgbrain memory export [--format jsonl|markdown] [--output <path>]
  orgbrain memory reviews [--tenant-id <id>] [--project-id <id>] [--limit <1-200>]
  orgbrain memory extraction enqueue --client codex|claude|cursor --input <transcript> --workspace <path> --project-id <id> --execute
  orgbrain memory extraction run|status --project-id <id> [--limit <1-100>] [--queue-dir <path>] [--db <path>] [--execute]
  orgbrain memory extraction status --project-id <id> --worker
  orgbrain memory feedback report [json-payload]
  orgbrain memory feedback review <feedback-id> --decision confirm|reject
  orgbrain memory relation propose [json-payload]
  orgbrain memory relation review <relation-id> --decision confirm|reject|resolve
  orgbrain memory issues [--tenant-id <id>] [--project-id <id>]
  orgbrain memory aging-plan [--tenant-id <id>] [--project-id <id>]
  orgbrain memory restore-version <memory-id> --version <n>
  orgbrain memory import conversation --input <file> [--backend local|remote-mcp] [--mcp-url <https-url>] [--expected-plan-hash <sha256> --execute]
  orgbrain remote login --mcp-url <https-url> --tenant-id <id> --project-id <id> --principal-id <canonical-id> [--mode loopback|device] [--execute]
  orgbrain remote <status|refresh|logout> [--profile <name>]
  orgbrain remote search <query> [--profile <name>] [--limit <n>]
  orgbrain remote stage --input <summary.json> [--expected-plan-hash <sha256> --execute]
  orgbrain remote confirmation-status --confirmation-token <token>
  orgbrain remote confirm --input <actual-review.json>
  orgbrain memory propose|confirm|confirmation-status [json-payload]
  orgbrain memory context <query> --tenant-id <id> --project-id <id> --task-id <id> --principal-id <id> [--token-budget <n>]
  orgbrain memory import codex-sessions [--workspace <path>] [--sessions-root <path>] [--since <ISO-8601>] [--until <ISO-8601>] [--output <path>]
  orgbrain memory import codex-sessions --plan <path> --expected-plan-hash <sha256> [--apply-report <path>] --execute
  orgbrain memory import codex-attempts --workspace <path> [--sessions-root <path>] [--output <path>]
  orgbrain memory import codex-attempts --workspace <path> --plan <path> --expected-plan-hash <sha256> --execute
  orgbrain memory skill preview <memory-id> [--project <path>]
  orgbrain memory skill install <memory-id> [--project <path>] [--force]
  orgbrain activity ingest <codex|claude|cursor|opencode> [json-payload]
  orgbrain activity ingest-otlp <codex|claude|cursor|opencode> [OTLP-json-payload]
  orgbrain activity search [query] [--tenant-id <id>] [--project-id <id>] [--harness <name>] [--action <action>] [--since <ISO-8601>]
  orgbrain activity show <event-id> [--tenant-id <id>]
  orgbrain activity timeline [--tenant-id <id>] [--project-id <id>] [--session-id <id>]
  orgbrain activity summary [--tenant-id <id>] [--project-id <id>]
  orgbrain activity scan [--tenant-id <id>] [--project-id <id>]
  orgbrain category list [--tenant-id <id>] [--include-inactive]
  orgbrain category create --slug <slug> --label <label> [--description <text>]
  orgbrain category update <category-id> [--slug <slug>] [--label <label>] [--active true|false]
  orgbrain profile show [--principal <principal>]
  orgbrain profile set --display-name <name> [--full-name <name>] [--email <email>] [--avatar-url <url>]
  orgbrain organization show
  orgbrain organization set [--slug <slug>] [--display-name <name>] [--allowed-email-domains <a,b>] [--self-registration true|false]
  orgbrain user list
  orgbrain user create --email <email> --display-name <name> [--full-name <name>] [--role <role>]
  orgbrain user update <principal> [--display-name <name>] [--full-name <name>] [--status <status>]
  orgbrain group list
  orgbrain group create --name <name> [--slug <slug>] [--description <text>]
  orgbrain group add-member <group-id> --principal <principal> [--role owner|admin|member]
  orgbrain group archive <group-id>
  orgbrain usage configure --mode off|a|b|c [--collect] [--sync]
  orgbrain usage status
  orgbrain usage report [--tenant-id <id>] [--project-id <id>]
    [--since <RFC3339>] [--until <RFC3339>]
  orgbrain usage context [json-payload]
  orgbrain usage history [--source-id <id>] [--project-id <id>]
  orgbrain usage evaluate [json-payload]
  orgbrain usage revoke <context-id>
  orgbrain usage rebuild [json-payload]
  orgbrain usage sync [--tenant-id id] [--limit 50] [--watch] [--interval 60]
  orgbrain usage record [json-payload]
  orgbrain usage state [json-payload]
  orgbrain effect record [json-payload]
  orgbrain impact start [json-payload]
  orgbrain impact report <external-run-id> [json-payload]
  orgbrain impact summary [--tenant-id <id>] [--project-id <id>]
  orgbrain failure-pattern list [--tenant-id <id>] [--project-id <id>]
  orgbrain failure-pattern create [json-payload]
  orgbrain failure-pattern update <pattern-id> [json-payload]
  orgbrain telemetry sync [--limit <n>]
  orgbrain metrics memory-impact [--tenant-id <id>] [--group-by memory|business_category|work_type|project|day] [--day YYYY-MM-DD]
  orgbrain pack list [--tenant-id <id>]
  orgbrain pack install <pack-id|manifest-path> [--tenant-id <id>]
  orgbrain pack validate <pack-id|manifest-path>
  orgbrain metric snapshot ingest [json-payload]
  orgbrain recall preview <prompt> [--tenant-id <id>] [--project-id <id>]
  orgbrain recall feedback [json-payload]
  orgbrain portable export [--tenant-id <id>] [--output <path>]
  orgbrain portable import [--tenant-id <id>] [--apply]
  orgbrain portable promote --archive-digest <sha256> [--tenant-id <id>]
  orgbrain index rebuild
  orgbrain index rebuild-dense [--tenant-id <id>] [--project-id <id>]
  orgbrain evidence run -- <command> [args...]
  orgbrain backup create [--output <path>]
  orgbrain backup verify --from <path>
  orgbrain backup restore --from <path>
  orgbrain migrate --from <legacy-sqlite>
  orgbrain serve [--host 127.0.0.1] [--port 8788]
  orgbrain mcp [--compat 2025-11-25 --legacy-until <ISO-8601>]
  orgbrain event ingest <codex|claude|opencode|openclaw> [json-payload]
  orgbrain hook <codex-context|codex-stop|codex-pre-tool|codex-post-tool|codex-pre-compact|claude-context|claude-stop|cursor-context|cursor-stop|flush>
  orgbrain maintenance <run|status|install|uninstall> [--schedule daily] [--apply] [--execute]
  orgbrain autonomy <status|explain|configure|freeze|rollback|run> [--workspace <path>] [--scope workspace|tenant] [--profile <profile>] [--mode <mode>] [--run <run-id>] [--evidence <json>] [--state-dir <path>] [--state-file <path>] [--judge-runner <module>] [--quarantine-runner <module>] [--qualification-runner <module>] [--scan-sessions] [--sessions-root <path>] [--dry-run] [--execute]
  orgbrain cf doctor [--root <checkout>] [--live] [--mcp-url <https-url>] [--hook-url <https-url>]
  orgbrain cf provision [--root <checkout>] [--with-vectorize] [--with-managed-oauth --mcp-host <host> --hook-host <host> --access-policy-id <id> --hook-access-policy-id <id>] [--execute]
  orgbrain connector setup <codex|claude|cursor|opencode|openclaw> [--mode mcp|remote-mcp|cloud-hooks|minimal-hooks] [--mcp-protocol modern|legacy] [--legacy-until <ISO-8601>] [--url <https-url>] [--maintenance daily|off] [--cli-path <local-memory.mjs>] [--scope user|project] [--execute] [--approve-hooks]
  orgbrain connector inventory [--tenant-id <id>] [--project-id <id>]

Compatibility aliases:
  orgbrain upsert | search | list | export-markdown

Input:
  capture and revise accept JSON or plain text on stdin.
  memory capture and memory get accept --target-tenant-id all for shared memory. JSON uses MemoryRecord v2
  snake_case fields. Local mode performs no external network requests.

Environment:
  ORGBRAIN_LOCAL_DB  SQLite path (default: ~/.org-brain/memory.sqlite)
  ORGBRAIN_WIKI_SSH_TARGET  SSH host alias for the optional personal Wiki
  ORGBRAIN_ENABLE_CLOUD_MEMORY=true enables telemetry outbox and sync
  ORGBRAIN_API_URL and ORGBRAIN_API_KEY are required by telemetry sync
  ORGBRAIN_LOCAL_EMBEDDING_PROVIDER=qwen-ollama enables local dense embeddings
  ORGBRAIN_LOCAL_EMBEDDING_URL=http://127.0.0.1:11434 selects the loopback Ollama endpoint
`);
}

function parseArgs(argv) {
  const positional = [];
  const values = new Map();
  const repeated = new Map();
  const flags = new Set();
  const optionCounts = new Map();
  const assignedFlags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equalsIndex = arg.indexOf("=");
    const [name, inline] = equalsIndex === -1 ? [arg, undefined] : [arg.slice(0, equalsIndex), arg.slice(equalsIndex + 1)];
    optionCounts.set(name, (optionCounts.get(name) ?? 0) + 1);
    if (["--collect", "--sync", "--watch", "--json", "--help", "--force", "--live", "--execute", "--approve-hooks", "--with-vectorize", "--with-managed-oauth", "--apply", "--include-inactive", "--dry-run", "--scan-sessions", "--worker", "--all-projects", "--include-evidence", "--no-fallback", "--observe", "--enable", "--pause"].includes(name)) {
      flags.add(name);
      if (inline !== undefined) assignedFlags.add(name);
      continue;
    }
    const value = inline ?? argv[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    if (["--tag", "--entity", "--conflict", "--page"].includes(name)) {
      repeated.set(name, [...(repeated.get(name) ?? []), value]);
    } else {
      values.set(name, value);
    }
  }
  return {
    positional,
    flags,
    names: () => [...values.keys(), ...repeated.keys(), ...flags],
    ambiguousOptions: () => assignedFlags.size > 0 || [...optionCounts.values()].some(count => count > 1),
    get(name, fallback = undefined) {
      return values.get(name) ?? fallback;
    },
    all(name) {
      return repeated.get(name) ?? [];
    }
  };
}

async function readStdin(maxBytes = Infinity) {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.from(chunk);
    bytes += value.length;
    if (bytes > maxBytes) throw new Error("task_checkpoint_input_too_large");
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function gitCommit(root) {
  return new Promise((resolveCommit) => {
    const child = spawn("git", ["rev-parse", "HEAD"], {
      cwd: root,
      shell: false,
      stdio: ["ignore", "pipe", "ignore"]
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("error", () => resolveCommit(null));
    child.on("exit", (code) => resolveCommit(code === 0 ? output.trim() || null : null));
  });
}

function parseJsonOption(raw, fallback) {
  if (!raw) return fallback;
  const parsed = JSON.parse(raw);
  return parsed;
}

async function readPayload(args) {
  const stdin = await readStdin();
  let body = {};
  if (stdin.startsWith("{")) body = JSON.parse(stdin);
  else if (stdin) body.content = stdin;
  const content = args.get("--content");
  const summary = args.get("--summary");
  return {
    ...body,
    ...(content !== undefined ? { content } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(args.get("--tenant-id") ? { tenant_id: args.get("--tenant-id") } : {}),
    ...(args.get("--project-id") ? { project_id: args.get("--project-id") } : {}),
    ...(args.get("--business-category-id") ? { business_category_id: args.get("--business-category-id") } : {}),
    ...(args.get("--work-type") ? { work_type: args.get("--work-type") } : {}),
    ...(args.get("--source") ? { source: args.get("--source") } : {}),
    ...(args.get("--external-key") ? { external_key: args.get("--external-key") } : {}),
    ...(args.get("--kind") ? { kind: args.get("--kind") } : {}),
    ...(args.get("--scope-type") ? { scope_type: args.get("--scope-type") } : {}),
    ...(args.get("--scope-key") ? { scope_key: args.get("--scope-key") } : {}),
    ...(args.get("--actor-type") ? { actor_type: args.get("--actor-type") } : {}),
    ...(args.get("--actor-id") ? { actor_id: args.get("--actor-id") } : {}),
    ...(args.get("--valid-from") ? { valid_from: Number(args.get("--valid-from")) } : {}),
    ...(args.get("--valid-until") ? { valid_until: Number(args.get("--valid-until")) } : {}),
    ...(args.get("--confidence") ? { confidence_score: Number(args.get("--confidence")) } : {}),
    ...(args.get("--utility") ? { utility_score: Number(args.get("--utility")) } : {}),
    ...(args.get("--rationale") ? { rationale: args.get("--rationale") } : {}),
    ...(args.all("--tag").length ? { tags: args.all("--tag") } : {}),
    ...(args.all("--entity").length ? { entities: args.all("--entity") } : {}),
    ...(args.all("--conflict").length ? { conflicts: args.all("--conflict") } : {}),
    ...(args.get("--source-references")
      ? { source_references: parseJsonOption(args.get("--source-references"), []) }
      : {}),
    ...(args.get("--evidence") ? { evidence: parseJsonOption(args.get("--evidence"), []) } : {}),
    ...(args.get("--permissions") ? { permissions: parseJsonOption(args.get("--permissions"), []) } : {})
  };
}

async function readDomainPackManifest(reference) {
  if (!reference) throw new Error("pack manifest path or pack id is required");
  const aliases = {
    "function.build-engineering": "build-engineering",
    "function.sre": "sre",
    "function.sales": "sales",
    "function.pdm-b2c-marketplace": "pdm-b2c"
  };
  const path = aliases[reference]
    ? new URL(`../../../domain-packs/first-party/${aliases[reference]}/manifest.json`, import.meta.url)
    : resolve(reference);
  return JSON.parse(await readFile(path, "utf8"));
}

function validateDomainPackManifest(manifest) {
  if (manifest?.contract_version !== "domain-pack/v1" || !manifest.pack_id || !manifest.version) throw new Error("invalid_domain_pack_manifest");
  if (!manifest.recall_profile || !["standard", "high_assurance"].includes(manifest.recall_profile.risk_mode)) throw new Error("invalid_recall_profile");
  if (manifest.recall_profile.risk_mode === "high_assurance" && !(manifest.recall_profile.required_scope_keys?.length > 0)) throw new Error("high_assurance_scope_required");
  if (Object.hasOwn(manifest, "prompt") || Object.hasOwn(manifest, "sql") || Object.hasOwn(manifest, "code")) throw new Error("executable_or_prompt_content_forbidden");
  return manifest;
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function runEvidenceCommand(argv) {
  if (argv.length === 0) throw new Error("evidence run requires a command after --");
  const attestationKey = process.env.ORGBRAIN_EVIDENCE_ATTESTATION_KEY;
  if (!attestationKey || attestationKey.length < 32) {
    throw new Error("ORGBRAIN_EVIDENCE_ATTESTATION_KEY must contain at least 32 characters");
  }
  const startedAt = Date.now();
  const child = spawn(argv[0], argv.slice(1), {
    cwd: process.cwd(),
    shell: false,
    stdio: "ignore"
  });
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit(code ?? (signal ? 128 : 1)));
  });
  const completedAt = Date.now();
  const commandHash = crypto.createHash("sha256").update(JSON.stringify(argv)).digest("hex");
  const payload = {
    schema_version: 1,
    command_hash: commandHash,
    exit_code: exitCode,
    started_at: startedAt,
    completed_at: completedAt,
    cwd_hash: crypto.createHash("sha256").update(process.cwd()).digest("hex")
  };
  const signature = crypto.createHmac("sha256", attestationKey).update(JSON.stringify(payload)).digest("hex");
  emit({ ok: exitCode === 0, ...payload, attestation_ref: `hmac-sha256:${signature}` });
  if (exitCode !== 0) process.exitCode = exitCode;
}

async function collect(iterable, limit = Infinity) {
  const rows = [];
  for await (const item of iterable) {
    rows.push(item);
    if (rows.length >= limit) break;
  }
  return rows;
}

function toMarkdown(records) {
  return records
    .map((record) => {
      const metadata = [
        `- id: ${record.id}`,
        `- tenant: ${record.tenant_id}`,
        record.project_id ? `- project: ${record.project_id}` : null,
        `- kind: ${record.kind}`,
        `- state: ${record.lifecycle_state}`,
        `- source: ${record.source}`,
        `- version: ${record.current_version}`,
        `- content_hash: ${record.content_hash}`,
        record.tags.length ? `- tags: ${record.tags.join(", ")}` : null
      ].filter(Boolean);
      return `## ${record.summary || record.id}\n\n${metadata.join("\n")}\n\n${record.content}\n`;
    })
    .join("\n");
}

async function writeOutput(path, text) {
  const { writeFile } = await import("node:fs/promises");
  const destination = resolve(path);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, text, { encoding: "utf8", mode: 0o600 });
  return destination;
}

async function handleMemory(store, action, rest, args) {
  if (action === "import" && rest[0] === "conversation") {
    const { runConversationImportCommand } = await import("./conversation-memory-import.mjs");
    emit(await runConversationImportCommand({ store, args }));
    return;
  }
  if (["propose", "confirm", "confirmation-status", "context"].includes(action)) {
    const { handleLocalMcpRequest } = await import("./local-mcp.mjs");
    const name = { propose: "orgbrain_memories_propose", confirm: "orgbrain_memories_confirm", "confirmation-status": "orgbrain_memories_confirmation_status", context: "orgbrain_context_enrich" }[action];
    let payload;
    if (action === "context") {
      const tenant = args.get("--tenant-id"), project = args.get("--project-id"), task = args.get("--task-id"), principal = args.get("--principal-id");
      if (!tenant || !project || !task || !principal || !rest.length) throw new Error("memory_context_requires_query_tenant_project_task_principal");
      payload = { tenant_id: tenant, project_id: project, task_id: task, principal_id: principal, query: rest.join(" "), work_type: args.get("--work-type", "implementation"),
        token_budget: Number(args.get("--token-budget", 1500)), top_k: Number(args.get("--limit", 3)), usage_purpose: "task" };
    } else payload = await readStructuredPayload(args, rest);
    const response = await handleLocalMcpRequest(store, { method: "tools/call", params: { name, arguments: payload } });
    if (response.isError) throw new Error(response.content?.[0]?.text || "memory_review_failed");
    const result = JSON.parse(response.content[0].text);
    if (action !== "context") {
      const { recordConversationReviewReceipt } = await import("./conversation-memory-import.mjs");
      await recordConversationReviewReceipt(store, name, payload, result);
    }
    emit(result);
    return;
  }
  if (action === "import") {
    const { runCodexSessionImportCommand } = await import("./codex-session-import.mjs");
    emit(await runCodexSessionImportCommand({ store, args, rest }));
    return;
  }
  const tenantId = args.get("--tenant-id", "default");
  if (action === "wiki" && rest[0] === "assess") {
    const { assessLocalWiki } = await import("./lib/wiki-memory-assessment.mjs");
    const changedSince = args.get("--changed-since") ? Date.parse(args.get("--changed-since")) : null;
    if (changedSince !== null && !Number.isFinite(changedSince)) throw new Error("invalid_wiki_changed_since");
    emit(await assessLocalWiki({ store, dbPath: store.dbPath, tenantId,
      projectId: args.get("--project-id"), vault: args.get("--vault"), config: args.get("--config"),
      pages: args.all("--page").length ? args.all("--page") : undefined, changedSince,
      limit: Number(args.get("--limit", "10")), principalId: args.get("--principal-id", null) }));
    return;
  }
  const principal = process.env.USER || "local-user";
  if (action === "feedback" && rest[0] === "report") {
    emit(await store.reportMemoryFeedback({...await readPayload(args),tenant_id:tenantId,reporter_principal:principal}));
    return;
  }
  if (action === "feedback" && rest[0] === "review") {
    emit(await store.reviewMemoryFeedback({tenant_id:tenantId,feedback_id:rest[1],decision:args.get("--decision"),reviewer_principal:principal}));
    return;
  }
  if (action === "relation" && rest[0] === "propose") {
    emit(await store.proposeMemoryRelation({...await readPayload(args),tenant_id:tenantId,proposer_principal:principal}));
    return;
  }
  if (action === "relation" && rest[0] === "review") {
    emit(await store.reviewMemoryRelation({tenant_id:tenantId,relation_id:rest[1],decision:args.get("--decision"),reviewer_principal:principal}));
    return;
  }
  if (action === "issues") {
    emit(await store.listMemoryIntegrityIssues(tenantId,args.get("--project-id",null)));
    return;
  }
  if (action === "aging-plan") {
    emit(await store.planEpisodicAging(tenantId,args.get("--project-id",null)));
    return;
  }
  if (action === "restore-version") {
    emit(await store.restoreMemoryVersion(tenantId,rest[0],Number(args.get("--version")),principal));
    return;
  }
  if (action === "skill") {
    const [skillAction, memoryId] = rest;
    if (!memoryId || !["preview", "install"].includes(skillAction)) {
      throw new Error("memory skill requires preview|install and a memory id");
    }
    const { installMemorySkill, previewMemorySkill } = await import("./lib/memory-skill.mjs");
    const options = {
      tenantId,
      memoryId,
      projectRoot: args.get("--project", process.cwd()),
      force: args.flags.has("--force")
    };
    emit(skillAction === "preview"
      ? await previewMemorySkill(store, options)
      : await installMemorySkill(store, options));
    return;
  }
  if (action === "reviews") {
    const { TaskCommitmentStore } = await import("./lib/task-commitment-store.mjs");
    emit({ source: "local_hook_observations", ...await new TaskCommitmentStore(store.dbPath).memoryReviewStatus({
      tenantId, projectId: args.get("--project-id", null), limit: Number(args.get("--limit", "100"))
    }) });
    return;
  }
  if (action === "capture" || action === "upsert") {
    const payload = await readPayload(args);
    const target = args.get("--target-tenant-id") ?? payload.target_tenant_id;
    if (target !== undefined && target !== "all") throw new Error("target_tenant_id_must_be_all");
    emit(await store.capture({
      tenant_id: "default",
      project_id: null,
      kind: "episodic",
      lifecycle_state: "active",
      scope_type: payload.project_id ? "project" : "tenant",
      scope_key: payload.project_id || payload.tenant_id || "default",
      content: "",
      summary: null,
      tags: [],
      entities: [],
      source: "local",
      source_references: [],
      external_key: null,
      actor_type: "principal",
      actor_id: process.env.USER || "local-user",
      valid_from: null,
      valid_until: null,
      confidence_score: null,
      utility_score: null,
      rationale: null,
      evidence: [],
      conflicts: [],
      permissions: [],
      ...payload,
      ...(target === "all" ? { target_tenant_id: "all", tenant_id: "all", project_id: null, scope_type: "tenant", scope_key: "all" } : {})
    }));
    return;
  }
  if (action === "get") {
    emit(await store.getMemoryDetail({
      tenant_id: tenantId,
      target_tenant_id: args.get("--target-tenant-id"),
      memory_id: rest[0],
      expected_version: Number(args.get("--expected-version")),
      principal_id: args.get("--principal-id", null),
      project_id: args.get("--project-id", null),
      business_category_id: args.get("--business-category-id", null),
      work_type: args.get("--work-type", null)
    }));
    return;
  }
  if (action === "search") {
    const query = rest.join(" ").trim() || args.get("--query", "");
    const retrieval = {};
    const defaultLimit = store.relevanceSelector?.provider === "working-llm" ? 20 : 10;
    const outputLimit = Math.max(1, Math.min(100, Number(args.get("--limit", defaultLimit)) || defaultLimit));
    let results = await store.search({
      retrieval_metadata: retrieval,
      tenant_id: tenantId,
      project_id: args.get("--project-id", null),
      principal_id: args.get("--principal-id", null),
      business_category_id: args.get("--business-category-id", null),
      work_type: args.get("--work-type", null),
      task_id: args.get("--task-id", null),
      use_snapshot_id:args.get("--use-snapshot-id",null),
      use_context: {conditions:args.get("--conditions", ""),constraints:args.get("--constraints", "")},
      query,
      limit: store.relevanceSelector?.provider === "working-llm" ? outputLimit : Math.max(outputLimit, store.relevanceSelector?.candidateLimit ?? 0),
      search_mode: args.get("--search-mode", "hybrid_v4")
    });
    const selection = await store.selectMemorySearchResults(results, { tenant_id: tenantId,
      project_id: args.get("--project-id", null), principal_id: args.get("--principal-id", null), query,
      business_category_id: args.get("--business-category-id", null), work_type: args.get("--work-type", null),
      use_context: { conditions: args.get("--conditions", ""), constraints: args.get("--constraints", "") },
      usage_purpose: args.get("--usage-purpose", "unclassified") });
    const delivery = memorySearchDelivery(selection, outputLimit);
    results = delivery.results;
    const usage = await store.recordUsage({
      tenant_id: tenantId,
      project_id: args.get("--project-id", null),
      task_id: args.get("--task-id", null),
      capability: "memory_search",
      usage_purpose: args.get("--usage-purpose", "unclassified"),
      access_path: "search",
      request_source: "local",
      requested_business_category_id: args.get("--business-category-id", null),
      requested_work_type: args.get("--work-type", null),
      items: delivery.items
    });
    emit({ results, ...(delivery.candidates ? {candidates:delivery.candidates,selection_guidance:delivery.selection_guidance} : {}), meta: { retrieval, ...(delivery.local_relevance ? {local_relevance:delivery.local_relevance} : {}), usage_id: usage.usage_id,usage_item_ids:usage.usage_item_ids,usage_items:usage.usage_items,use_history:results[0]?.use_history_meta, verification_sampled: usage.verification_sampled,
      ...(selection.memory_judgment.mode !== "off" ? { memory_judgment: selection.memory_judgment } : {}) } });
    return;
  }
  if (action === "revise") {
    const memoryId = rest[0];
    if (!memoryId) throw new Error("memory revise requires <memory-id>");
    emit(await store.revise(tenantId, memoryId, await readPayload(args)));
    return;
  }
  if (action === "suppress") {
    const memoryId = rest[0];
    if (!memoryId) throw new Error("memory suppress requires <memory-id>");
    const reason = args.get("--reason");
    if (!reason) throw new Error("memory suppress requires --reason");
    emit(await store.suppress(tenantId, memoryId, reason, {
      actor_type: "principal",
      actor_id: process.env.USER || "local-user"
    }));
    return;
  }
  if (action === 'prune-transient') {
    const {pruneTransientMemories}=await import('./lib/memory-prune.mjs');
    emit(await pruneTransientMemories(store,{tenantId,projectId:args.get('--project-id',null),apply:args.flags.has('--apply')}));
    return;
  }
  if (action === 'retention') {
    if (args.ambiguousOptions() || rest.length) throw Error('retention_invalid_args');
    const { inspectRetention, keepMemory, runMemoryRetention, setRetentionPolicy } = await import('./lib/memory-retention.mjs');
    const scope = { tenantId, projectId: args.get('--project-id', null) };
    const enable = args.flags.has('--enable'), pause = args.flags.has('--pause'), keep = args.get('--keep', null);
    const observe = args.flags.has('--observe');
    if ([enable, pause, Boolean(keep), observe].filter(Boolean).length > 1 || (observe && scope.projectId)) throw Error('retention_action_conflict');
    if (observe) emit(await runMemoryRetention(store, { tenantId, observeOnly: true }));
    else if (keep) emit(await keepMemory(store, { ...scope, memoryId: keep }));
    else if (enable || pause) emit(await setRetentionPolicy(store, { ...scope, enable, expectedPlanHash: args.get('--expected-plan-hash', null) }));
    else emit(await inspectRetention(store, scope));
    return;
  }
  if (action === "delete") {
    const memoryId = rest[0];
    if (!memoryId) throw new Error("memory delete requires <memory-id>");
    emit(await store.delete(tenantId, memoryId, {
      actor_type: "principal",
      actor_id: process.env.USER || "local-user"
    }));
    return;
  }
  if (action === "list") {
    emit(await collect(
      store.export(tenantId, args.get("--project-id", null)),
      Math.max(1, Math.min(500, Number(args.get("--limit", 20))))
    ));
    return;
  }
  if (action === "export" || action === "export-markdown") {
    const records = await collect(store.export(tenantId, args.get("--project-id", null)));
    const format = action === "export-markdown" ? "markdown" : args.get("--format", "jsonl");
    const text = format === "markdown"
      ? toMarkdown(records)
      : `${records.map((record) => JSON.stringify(record)).join("\n")}${records.length ? "\n" : ""}`;
    const output = args.get("--output");
    if (output) emit({ ok: true, path: await writeOutput(output, text), count: records.length });
    else process.stdout.write(text);
    return;
  }
  throw new Error(`unknown memory command: ${action || "(missing)"}`);
}

async function handleCategory(store, action, rest, args) {
  const tenantId = args.get("--tenant-id", "default");
  if (action === "list") {
    emit(await store.listBusinessCategories(tenantId, {
      includeInactive: args.flags.has("--include-inactive")
    }));
    return;
  }
  if (action === "create") {
    emit(await store.createBusinessCategory(tenantId, {
      slug: args.get("--slug"),
      label: args.get("--label"),
      description: args.get("--description")
    }));
    return;
  }
  if (action === "update") {
    const categoryId = rest[0];
    if (!categoryId) throw new Error("category update requires <category-id>");
    const active = args.get("--active");
    emit(await store.updateBusinessCategory(tenantId, categoryId, {
      ...(args.get("--slug") !== undefined ? { slug: args.get("--slug") } : {}),
      ...(args.get("--label") !== undefined ? { label: args.get("--label") } : {}),
      ...(args.get("--description") !== undefined ? { description: args.get("--description") } : {}),
      ...(active !== undefined ? { is_active: active === "true" || active === "1" } : {})
    }));
    return;
  }
  throw new Error(`unknown category command: ${action || "(missing)"}`);
}

async function handleDirectory(store, command, action, rest, args) {
  const tenantId = args.get("--tenant-id", "default");
  const localPrincipal = args.get("--principal", `user:${process.env.USER || "local"}`);
  if (command === "profile") {
    if (action === "show") emit(await store.getProfile(tenantId, localPrincipal));
    else if (action === "set") emit(await store.updateProfile(tenantId, localPrincipal, {
      display_name: args.get("--display-name"), full_name: args.get("--full-name"),
      email: args.get("--email"), avatar_url: args.get("--avatar-url")
    }));
    else throw new Error(`unknown profile command: ${action || "(missing)"}`);
    return;
  }
  if (command === "organization") {
    if (action === "show") emit(await store.getOrganization(tenantId));
    else if (action === "set") emit(await store.updateOrganization(tenantId, {
      slug: args.get("--slug"), display_name: args.get("--display-name"),
      ...(args.get("--allowed-email-domains") !== undefined ? {
        allowed_email_domains: args.get("--allowed-email-domains").split(",").map((value) => value.trim()).filter(Boolean)
      } : {}),
      ...(args.get("--self-registration") !== undefined ? {
        email_self_registration_enabled: ["true", "1"].includes(args.get("--self-registration"))
      } : {})
    }));
    else throw new Error(`unknown organization command: ${action || "(missing)"}`);
    return;
  }
  if (command === "user") {
    if (action === "list") emit(await store.listUsers(tenantId));
    else if (action === "create") emit(await store.createUser(tenantId, {
      email: args.get("--email"), display_name: args.get("--display-name"),
      full_name: args.get("--full-name"), role: args.get("--role")
    }, localPrincipal));
    else if (action === "update") {
      const principal = rest[0];
      if (!principal) throw new Error("user update requires <principal>");
      emit(await store.updateUser(tenantId, principal, {
        display_name: args.get("--display-name"), full_name: args.get("--full-name"), status: args.get("--status")
      }));
    } else throw new Error(`unknown user command: ${action || "(missing)"}`);
    return;
  }
  if (command === "group") {
    if (action === "list") emit(await store.listGroups(tenantId));
    else if (action === "create") emit(await store.createGroup(tenantId, {
      name: args.get("--name"), slug: args.get("--slug"), description: args.get("--description")
    }, localPrincipal));
    else if (action === "add-member") {
      const groupId = rest[0];
      if (!groupId || !args.get("--principal")) throw new Error("group add-member requires <group-id> and --principal");
      emit(await store.addGroupMember(tenantId, groupId, args.get("--principal"), args.get("--role", "member")));
    } else if (action === "archive") {
      const groupId = rest[0];
      if (!groupId) throw new Error("group archive requires <group-id>");
      emit(await store.archiveGroup(tenantId, groupId));
    } else throw new Error(`unknown group command: ${action || "(missing)"}`);
  }
}

async function readStructuredPayload(args, rest = []) {
  const raw = rest.join(" ").trim() || await readStdin();
  const payload = raw ? JSON.parse(raw) : {};
  return {
    ...payload,
    ...(args.get("--tenant-id") ? { tenant_id: args.get("--tenant-id") } : {})
  };
}

async function handleActivity(store, action, rest, args) {
  const tenantId = args.get("--tenant-id", "default");
  const projectId = args.get("--project-id", null);
  if (action === "ingest") {
    const harnessName = rest[0];
    if (!["codex", "claude", "cursor", "opencode", "openclaw"].includes(harnessName)) {
      throw new Error("activity ingest requires a supported harness");
    }
    const payload = await readStructuredPayload(args, rest.slice(1));
    emit(await store.recordActivity({
      ...payload,
      tenant_id: payload.tenant_id || tenantId,
      project_id: payload.project_id ?? projectId,
      harness_name: harnessName,
      collection_method: payload.collection_method || "manual",
      fidelity: payload.fidelity || "observed"
    }));
    return;
  }
  if (action === "ingest-otlp") {
    const harnessName = rest[0];
    if (!["codex", "claude", "cursor", "opencode", "openclaw"].includes(harnessName)) {
      throw new Error("activity ingest-otlp requires a supported harness");
    }
    const payload = await readStructuredPayload(args, rest.slice(1));
    const { normalizeOtlpActivities } = await import("./lib/agent-activity.mjs");
    const normalized = normalizeOtlpActivities(payload, {
      tenant_id: tenantId,
      project_id: projectId,
      harness_name: harnessName
    });
    const events = [];
    for (const event of normalized) events.push(await store.recordActivity(event));
    emit({ ingested: events.length, events });
    return;
  }
  if (action === "show") {
    if (!rest[0]) throw new Error("activity show requires an event id");
    const event = await store.getActivity(tenantId, rest[0]);
    if (!event) throw new Error("activity_not_found");
    emit(event);
    return;
  }
  const filters = {
    tenant_id: tenantId,
    project_id: projectId,
    harness_name: args.get("--harness", null),
    action: args.get("--action", null),
    category: args.get("--category", null),
    fidelity: args.get("--fidelity", null),
    session_id: args.get("--session-id", null),
    since: args.get("--since", null),
    until: args.get("--until", null),
    limit: Number(args.get("--limit", 100))
  };
  if (action === "search") {
    emit(await store.searchActivity({ ...filters, query: rest.join(" ").trim() || args.get("--query", null) }));
    return;
  }
  if (action === "timeline") {
    emit((await store.searchActivity(filters)).reverse());
    return;
  }
  if (action === "summary") {
    emit(await store.summarizeActivity(filters));
    return;
  }
  if (action === "scan") {
    const { scanActivitySecurity, validateActivityRules } = await import("./lib/agent-activity.mjs");
    const validation = validateActivityRules();
    const findings = scanActivitySecurity(await store.searchActivity({ ...filters, limit: 500 }));
    emit({ ok: validation.ok, rule_validation: validation, findings });
    return;
  }
  throw new Error(`unknown activity command: ${action || "(missing)"}`);
}

// Hook errors are appended to a shared log by the installed hook command. A
// bare message cannot be placed in time or attributed to a hook, so a failing
// hook reports when it ran, which hook it was and a non-identifying project id.
let failingHookProject = null;
function hookErrorLine(message) {
  if (process.argv[2] !== "hook") return message;
  const hook = /^[a-z][a-z0-9-]{0,40}$/u.test(process.argv[3] ?? "") ? process.argv[3] : "unknown";
  return `${new Date().toISOString()} hook=${hook} project=${failingHookProject ?? "-"} ${message}`;
}

async function recordHookActivity(store, hook, payload, tenantId = "default", projectId = null) {
  try {
    const hookCwd = typeof payload?.cwd === "string" ? payload.cwd.trim() : "";
    if (hookCwd) failingHookProject = projectIdFromDirectoryName(basename(hookCwd));
    const { agentActivityFromHook } = await import("./lib/agent-activity.mjs");
    const configuredDb = process.env.ORGBRAIN_LOCAL_DB || store.dbPath;
    const activityStore = resolve(configuredDb) === store.dbPath ? store : new LocalMemoryStore(configuredDb);
    return await activityStore.recordActivity(agentActivityFromHook({ hook, payload, tenantId, projectId }));
  } catch {
    return null;
  }
}

async function readRequestBody(request, maxBytes = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("request body too large");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function sendJson(response, status, body) {
  const data = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store"
  });
  response.end(data);
}

async function serve(store, args) {
  const host = args.get("--host", "127.0.0.1");
  if (
    !["127.0.0.1", "::1", "localhost"].includes(host) &&
    process.env.ORGBRAIN_ALLOW_NON_LOOPBACK !== "1"
  ) {
    throw new Error("local mode only permits loopback hosts; set ORGBRAIN_ALLOW_NON_LOOPBACK=1 to opt in");
  }
  const port = Number(args.get("--port", 8788));
  const { wikiServiceForStore } = await import("./lib/wiki-service.mjs");
  const { createWikiHttpHandler } = await import("./lib/wiki-http.mjs");
  const wikiHttp = createWikiHttpHandler(wikiServiceForStore(store));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1..65535");
  await store.init();
  const automaticBackups = process.env.ORGBRAIN_AUTO_BACKUP !== "false";
  const backupIntervalMs = Math.max(
    60_000,
    Number(process.env.ORGBRAIN_AUTO_BACKUP_INTERVAL_MS || 300_000)
  );
  const createAutomaticBackup = () => {
    const destination = join(
      dirname(store.dbPath),
      "backups",
      `auto-${new Date().toISOString().replaceAll(":", "-")}.sqlite`
    );
    return store.createBackup(destination);
  };
  const initialBackup = automaticBackups ? await createAutomaticBackup() : null;
  const server = createServer(async (request, response) => {
    try {
      if (await wikiHttp(request, response)) return;
      const requestUrl = new URL(request.url || "/", `http://${host}:${port}`);
      const path = requestUrl.pathname;
      const tenantId = requestUrl.searchParams.get("tenant_id") || "default";
      if (request.method === "GET" && path === "/health") {
        sendJson(response, 200, { ok: true, schema_version: MEMORY_SCHEMA_VERSION, mode: "local" });
      } else if (request.method === "POST" && path === "/v1/memories/capture") {
        sendJson(response, 201, await store.capture(await readRequestBody(request)));
      } else if (request.method === "POST" && path === "/v1/memories/search") {
        const body=await readRequestBody(request);
        const results=await store.search(body);
        if((await store.useHistory('status')).flags.collect) {
          const usage=await store.recordUsage({tenant_id:body.tenant_id||tenantId,project_id:body.project_id,task_id:body.task_id,requested_work_type:body.work_type,access_path:'search',request_source:'local',items:results.map((x,index)=>({source_type:'memory',source_id:x.memory.id,source_version:x.memory.current_version,rank:index+1,score:x.score.total}))});
          sendJson(response,200,{results,meta:{usage_id:usage.usage_id,usage_item_ids:usage.usage_item_ids,usage_items:usage.usage_items,use_history:results[0]?.use_history_meta}});
        } else sendJson(response,200,results);
      } else if (request.method === "GET" && path === "/v1/business-categories") {
        sendJson(response, 200, await store.listBusinessCategories(tenantId, {
          includeInactive: requestUrl.searchParams.get("include_inactive") === "true"
        }));
      } else if (request.method === "POST" && path === "/v1/business-categories") {
        const body = await readRequestBody(request);
        sendJson(response, 201, await store.createBusinessCategory(body.tenant_id || tenantId, body));
      } else if (request.method === "PATCH" && path.startsWith("/v1/business-categories/")) {
        const categoryId = decodeURIComponent(path.slice("/v1/business-categories/".length));
        const body = await readRequestBody(request);
        sendJson(response, 200, await store.updateBusinessCategory(body.tenant_id || tenantId, categoryId, body));
      } else if (request.method === "GET" && path === "/v1/auth/me") {
        const principal = requestUrl.searchParams.get("principal") || "user:local";
        sendJson(response, 200, { tenant_id: tenantId, profile: await store.getProfile(tenantId, principal) });
      } else if (request.method === "PUT" && path === "/v1/auth/me/profile") {
        const body = await readRequestBody(request);
        sendJson(response, 200, await store.updateProfile(body.tenant_id || tenantId, body.principal || "user:local", body));
      } else if (request.method === "GET" && path === "/v1/organization") {
        sendJson(response, 200, await store.getOrganization(tenantId));
      } else if (request.method === "PATCH" && path === "/v1/organization") {
        const body = await readRequestBody(request);
        sendJson(response, 200, await store.updateOrganization(body.tenant_id || tenantId, body));
      } else if (request.method === "GET" && path === "/v1/users") {
        sendJson(response, 200, { users: await store.listUsers(tenantId) });
      } else if (request.method === "POST" && path === "/v1/users") {
        const body = await readRequestBody(request);
        sendJson(response, 201, await store.createUser(body.tenant_id || tenantId, body));
      } else if (request.method === "GET" && path === "/v1/groups") {
        sendJson(response, 200, { groups: await store.listGroups(tenantId) });
      } else if (request.method === "POST" && path === "/v1/groups") {
        const body = await readRequestBody(request);
        sendJson(response, 201, await store.createGroup(body.tenant_id || tenantId, body));
      } else if (request.method === "GET" && path === "/v1/memory-use-contexts") {
        sendJson(response,200,await store.useHistory("history",{tenant_id:tenantId,source_id:requestUrl.searchParams.get("source_id"),project_id:requestUrl.searchParams.get("project_id"),before:requestUrl.searchParams.get("before"),limit:Number(requestUrl.searchParams.get("limit"))||20}));
      } else if (request.method === "POST" && ["/v1/memory-use-contexts","/v1/memory-use-evaluations"].includes(path)) {
        sendJson(response,201,await store.useHistory(path.endsWith("evaluations")?"evaluate":"record",{...await readRequestBody(request),principal_id:process.env.ORGBRAIN_USE_PRINCIPAL||"local"}));
      } else if (request.method === "POST" && /^\/v1\/memory-use-contexts\/[^/]+\/revoke$/.test(path)) {
        sendJson(response,200,await store.useHistory("revoke",{...await readRequestBody(request),principal_id:process.env.ORGBRAIN_USE_PRINCIPAL||"local",id:decodeURIComponent(path.split("/")[3])}));
      } else if (request.method === "POST" && ["/v1/memory-usage","/v1/memory-usages"].includes(path)) {
        sendJson(response, 201, await store.recordUsage(await readRequestBody(request)));
      } else if (request.method === "POST" && path === "/v1/memory-effects") {
        sendJson(response, 201, await store.recordEffect(await readRequestBody(request)));
      } else if (request.method === "POST" && path === "/v1/memory-impact-executions") {
        const body = await readRequestBody(request);
        sendJson(response, 201, await store.startMemoryImpact(
          body.tenant_id || tenantId,
          body,
          "local-http"
        ));
      } else if (request.method === "POST" && /^\/v1\/memory-impact-executions\/[^/]+\/report$/.test(path)) {
        const externalRunId = decodeURIComponent(path.split("/")[3]);
        const body = await readRequestBody(request);
        sendJson(response, 201, await store.reportMemoryImpactExecution(
          body.tenant_id || tenantId,
          externalRunId,
          body,
          "local-http"
        ));
      } else if (request.method === "GET" && path === "/v1/memory-impact-summary") {
        sendJson(response, 200, await store.memoryImpactSummary(tenantId, {
          project_id: requestUrl.searchParams.get("project_id"),
          from: Number(requestUrl.searchParams.get("from")) || undefined,
          to: Number(requestUrl.searchParams.get("to")) || undefined
        }));
      } else if (request.method === "GET" && path === "/v1/metrics/memory-impact") {
        sendJson(response, 200, await store.memoryImpactReport(tenantId, {
          source_type: requestUrl.searchParams.get("source_type"),
          source_id: requestUrl.searchParams.get("source_id"),
          business_category_id: requestUrl.searchParams.get("business_category_id"),
          work_type: requestUrl.searchParams.get("work_type"),
          day: requestUrl.searchParams.get("day"),
          group_by: requestUrl.searchParams.get("group_by")
        }));
      } else {
        sendJson(response, 404, { error: "not_found" });
      }
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.listen(port, host, () => {
    emit({
      ok: true,
      url: `http://${host}:${port}`,
      db: store.dbPath,
      automatic_backup: automaticBackups
        ? { interval_ms: backupIntervalMs, latest: initialBackup?.path ?? null }
        : { disabled: true }
    });
  });
  const backupTimer = automaticBackups
    ? setInterval(() => {
        void createAutomaticBackup().catch((error) => {
          process.stderr.write(`automatic backup failed: ${error instanceof Error ? error.message : String(error)}\n`);
        });
      }, backupIntervalMs)
    : null;
  backupTimer?.unref();
  const shutdown = () => {
    if (backupTimer) clearInterval(backupTimer);
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const raw = process.argv.slice(2);
  if (raw[0] === "evidence" && raw[1] === "run") {
    const delimiter = raw.indexOf("--", 2);
    await runEvidenceCommand(raw.slice(delimiter >= 0 ? delimiter + 1 : 2));
    return;
  }
  const args = parseArgs(raw);
  if (args.flags.has("--help") || raw.length === 0) {
    printHelp();
    return;
  }

  let [command, action, ...rest] = args.positional;
  if (command === 'memory' && action === 'extraction') {
    const {loadEnvFallbacks} = await import('./hook-memory-bridge.mjs');
    await loadEnvFallbacks();
    const {loadClientTurnRows, enqueueSessionExtraction, drainSessionExtraction, drainConfiguredSessionExtraction, inspectSessionExtraction, inspectSessionExtractionWorker, sessionExtractionAutorunEnabled} = await import('./lib/session-extraction.mjs');
    const projectId = args.get('--project-id');
    const allProjects = args.flags.has('--all-projects') && rest[0] === 'run';
    if (!projectId && !allProjects) throw new Error('project_id_required');
    const common = {projectId, tenantId: args.get('--tenant-id', 'default'), queueDir: args.get('--queue-dir'), dbPath: args.get('--db', process.env.ORGBRAIN_LOCAL_DB || DEFAULT_LOCAL_DB)};
    if (rest[0] === 'status') emit(await (args.flags.has('--worker') ? inspectSessionExtractionWorker : inspectSessionExtraction)(common));
    else {
      if (!args.flags.has('--execute')) throw new Error('session_extraction_requires_execute');
      if (rest[0] === 'auto-run') {
        if (!sessionExtractionAutorunEnabled()) throw new Error('session_extraction_autorun_disabled');
        emit(await drainSessionExtraction({...common, limit: 20}));
      }
      else if (rest[0] === 'run') emit(await (allProjects ? drainConfiguredSessionExtraction : drainSessionExtraction)({...common, limit: args.get('--limit', 20)}));
      else if (rest[0] === 'enqueue') {
        const client=args.get('--client'); const workspace=args.get('--workspace',process.cwd());
        const rows=await loadClientTurnRows({client,workspace,transcript_path:args.get('--input'),session_id:args.get('--session-id'),turn_id:args.get('--turn-id'),completed:true});
        emit(rows.length ? await enqueueSessionExtraction({...common,client,workspace,rows}) : {queued:0,status:'complete_turn_unavailable'});
      } else throw new Error('unknown_session_extraction_command');
    }
    return;
  }
  if (command === 'remote') {
    const { runRemoteCommand } = await import('./remote-cli.mjs');
    emit(await runRemoteCommand(action, rest, args));
    return;
  }
  if (["feature", "wiki"].includes(command)) {
    const { runWikiCli } = await import("./lib/wiki-cli.mjs");
    emit(await runWikiCli(command, action, rest, args, readStdin));
    return;
  }
  const commandWarnings = [];
  if (command === "cloud") {
    command = "cf";
    commandWarnings.push("orgbrain cloud is deprecated; use orgbrain cf (the alias will be removed after one release)");
    process.stderr.write(`${commandWarnings[0]}\n`);
  }
  const aliases = new Set(["upsert", "search", "list", "export-markdown"]);
  if (aliases.has(command)) {
    rest = action ? [action, ...rest] : rest;
    action = command;
    command = "memory";
  }

  if (command === "project-index" && action === "draft") {
    if (rest.length || args.ambiguousOptions() || args.names().some(name => !["--project-id", "--root", "--json"].includes(name))) throw new Error("project_index_invalid_command");
    const { draftProjectIndex } = await import("./lib/project-index-draft.mjs");
    emit(await draftProjectIndex({ root: args.get("--root", process.cwd()), projectId: args.get("--project-id") }));
    return;
  }

  if (command === "task" && action === "checkpoint") {
    const [operation] = rest;
    const needsInput = ["save", "propose-lesson", "report"].includes(operation);
    const flags = new Set(["--db", "--task-id", "--json", ...(needsInput ? ["--input"] : [])]);
    if (rest.length !== 1 || !["save", "resume", "inspect", "stats", "report", "propose-lesson"].includes(operation) || args.ambiguousOptions()
      || args.names().some((name) => !flags.has(name))
      || (needsInput && args.get("--input") !== "-")) throw new Error("task_checkpoint_invalid_command");
    const { resolveCloseoutIdentity, resolveCloseoutLessonIdentity, TASK_CLOSEOUT_MAX_BYTES } = await import("./lib/task-closeout.mjs");
    const { TaskCommitmentStore } = await import("./lib/task-commitment-store.mjs");
    const resolveIdentity = operation === "propose-lesson" ? resolveCloseoutLessonIdentity : resolveCloseoutIdentity;
    const identity = await resolveIdentity(process.cwd(), args.get("--task-id"));
    const db = new TaskCommitmentStore(args.get("--db", process.env.ORGBRAIN_LOCAL_DB || DEFAULT_LOCAL_DB));
    if (needsInput) {
      let checkpoint;
      try { checkpoint = JSON.parse(await readStdin(TASK_CLOSEOUT_MAX_BYTES)); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("task_checkpoint_invalid_json");
      }
      if (operation === "save") {
        emit({ ok: true, saved: true, ...(await db.saveCloseout(identity, checkpoint)) });
      } else if (operation === "report") {
        const { read_id, ...report } = checkpoint ?? {};
        emit({ ok: true, ...(await db.reportCloseoutUse(identity, read_id, report)) });
      } else {
        const { proposeTaskCloseoutLesson } = await import("./lib/task-closeout-learning.mjs");
        const proposal = await proposeTaskCloseoutLesson({
          store: new LocalMemoryStore(db.dbPath),
          checkpointStore: db, identity, input: checkpoint, principal: process.env.USER || "local-user"
        });
        emit({ saved: false, source_verification: "committed_document_passage", ...proposal });
      }
    } else if (operation === "stats") {
      emit({ ok: true, scope: "project", stats: await db.closeoutStats(identity) });
    } else {
      const result = operation === "resume" ? await db.resumeCloseoutTracked(identity) : await db.resumeCloseout(identity);
      emit({ ok: true, found: Boolean(result), ...(result ?? {}) });
    }
    return;
  }

  if (command === "workspace" && action === "resolve") {
    const { loadWorkspaceConfig, resolveWorkspaceMapping, workspacesFileFromEnv } = await import("./lib/workspace-config.mjs");
    const mapping = await resolveWorkspaceMapping(
      await loadWorkspaceConfig(workspacesFileFromEnv()),
      args.get("--root", process.cwd())
    );
    const projectId = mapping.entry?.project_id ?? null;
    emit({
      found: Boolean(projectId),
      project_id: projectId,
      tenant_id: mapping.entry?.tenant_id ?? null,
      workspace_root: mapping.root,
      source: mapping.source
    });
    if (!projectId) process.exitCode = 2;
    return;
  }

  if (command === "memory" && action === "import" && rest[0] === "conversation" && args.get("--backend", "local") === "remote-mcp") {
    await handleMemory(null, action, rest, args);
    return;
  }
  const store = new LocalMemoryStore(args.get("--db", process.env.ORGBRAIN_LOCAL_DB || DEFAULT_LOCAL_DB));
  if (command === "version") {
    emit({ ok: true, ...CLI_BUILD_INFO });
  } else if (command === "init") {
    await store.init();
    emit({ ok: true, db: store.dbPath, schema_version: MEMORY_SCHEMA_VERSION });
  } else if (command === "doctor") {
    const result = await store.doctor();
    const checkoutRoot = args.get("--root", null);
    const checkoutCommit = checkoutRoot ? await gitCommit(resolve(checkoutRoot)) : null;
    const cli = {
      ...CLI_BUILD_INFO,
      checkout_commit: checkoutCommit,
      matches_checkout: CLI_BUILD_INFO.commit && checkoutCommit
        ? CLI_BUILD_INFO.commit === checkoutCommit
        : null,
      reinstall_command: CLI_BUILD_INFO.commit && checkoutCommit && CLI_BUILD_INFO.commit !== checkoutCommit
        ? `npm install --global ${JSON.stringify(resolve(checkoutRoot))}`
        : null
    };
    const { loadEnvFallbacks, resolveMcpConfig } = await import("./hook-memory-bridge.mjs");
    const { loadWorkspaceConfig, resolveWorkspaceMapping, workspacesFileFromEnv } = await import("./lib/workspace-config.mjs");
    const { TaskCommitmentStore } = await import("./lib/task-commitment-store.mjs");
    await loadEnvFallbacks();
    const workspace = await resolveWorkspaceMapping(await loadWorkspaceConfig(workspacesFileFromEnv()), checkoutRoot || process.cwd());
    const review = await new TaskCommitmentStore(process.env.ORGBRAIN_LOCAL_DB || store.dbPath).memoryReviewStatus({
      tenantId: workspace.entry?.tenant_id || process.env.ORGBRAIN_TENANT_ID || "default", projectId: workspace.entry?.project_id ?? null
    });
    const mcp = resolveMcpConfig();
    const { connectorInventory } = await import("./lib/connector-inventory.mjs");
    const inventory = await connectorInventory({
      store,
      homeDir: homedir(),
      tenantId: workspace.entry?.tenant_id || process.env.ORGBRAIN_TENANT_ID || "default",
      projectId: workspace.entry?.project_id ?? null
    });
    const hookWarnings = [
      ...inventory.warnings,
      ...(process.env.ORGBRAIN_LOCAL_HOOK_CAPTURE === "false" && inventory.connectors.some((item) => item.managed)
        ? [{ code: "hook_capture_disabled", detail: "managed hooks exist while local hook capture is disabled" }]
        : [])
    ];
    emit({ ...result, cli: { ...cli, executable: process.execPath, entrypoint: process.argv[1] }, workspace,
      hook_mcp: { configured: mcp.complete, hostname: mcp.url ? new URL(mcp.url).hostname : null, live_connection: "not_checked" },
      connector_inventory: inventory,
      hook_warnings: hookWarnings,
      memory_review: { states: review.states, activity: review.activity, recent_label_count: review.labels.length } });
    if (!result.ok) process.exitCode = 1;
  } else if (command === "memory") {
    await handleMemory(store, action, rest, args);
  } else if (command === "activity") {
    await handleActivity(store, action, rest, args);
  } else if (command === "category") {
    await handleCategory(store, action, rest, args);
  } else if (["profile", "organization", "user", "group"].includes(command)) {
    await handleDirectory(store, command, action, rest, args);
  } else if (command === "pipeline") {
    const {handlePipelineCLI}=await import('./lib/memory-pipeline-cli.mjs');
    emit(await handlePipelineCLI(store,action,await readStructuredPayload(args,rest)));
  } else if (command === "usage" && ["assess","assessments","collect"].includes(action)) {
    const handlers=await import('./lib/memory-pipeline-cli.mjs');
    const payload=await readStructuredPayload(args,rest);
    emit(await (action==='collect'?handlers.handleUseCollect(store,payload):handlers.handleUseAssessment(store,action,payload)));
  } else if (command === "usage" && action === "sync") {
    const syncOptions={apiBase:process.env.ORGBRAIN_API_URL || process.env.ORGBRAIN_API_BASE,apiKey:process.env.ORGBRAIN_API_KEY,tenantId:args.get("--tenant-id","default"),limit:Number(args.get("--limit",50))};
    const watch=args.flags.has("--watch");
    const interval=Number(args.get("--interval",60));
    if(!Number.isFinite(interval)||interval<5||interval>3600) throw new Error("sync_interval_must_be_5_to_3600_seconds");
    const controller=new AbortController();
    const stop=()=>controller.abort();
    process.once('SIGTERM',stop);process.once('SIGINT',stop);
    try {
      let first=true;
      do {
        const result=await store.syncMemoryUse(syncOptions);
        if(first||result.sent||result.failed) emit(result);
        first=false;
        if(!watch||controller.signal.aborted) break;
        const {setTimeout:delay}=await import('node:timers/promises');
        await delay(interval*1000,undefined,{signal:controller.signal}).catch(error=>{if(error.name!=='AbortError')throw error;});
      } while(!controller.signal.aborted);
    } finally {process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);}  } else if (command === "usage" && ["configure","status","report","context","history","evaluate","revoke","rebuild"].includes(action)) {
    const payload = ["context","evaluate","rebuild"].includes(action) ? await readStructuredPayload(args, rest) : {};
    emit(await store.useHistory(action === "context" ? "record" : action, {
      ...payload, tenant_id:args.get("--tenant-id",payload.tenant_id || "default"), principal_id:args.get("--principal",payload.principal_id || process.env.ORGBRAIN_USE_PRINCIPAL || "local"),
      ...(action === "configure" ? {mode:args.get("--mode","off"),collect:args.flags.has("--collect"),sync:args.flags.has("--sync")} : {}),
      ...(action === "report" ? {project_id:args.get("--project-id",null),since:args.get("--since",null),until:args.get("--until",null)} : {}),
      ...(action === "history" ? {source_id:args.get("--source-id",null),project_id:args.get("--project-id",null),before:args.get("--before",null),limit:Number(args.get("--limit",20))} : {}),
      ...(action === "revoke" ? {id:rest[0]} : {})
    }));
  } else if (command === "usage" && action === "record") {
    emit(await store.recordUsage(await readStructuredPayload(args, rest)));
  } else if (command === "usage" && action === "state") {
    const payload = await readStructuredPayload(args, rest);
    emit(await store.updateUsageStates(args.get("--tenant-id", payload.tenant_id || "default"), payload));
  } else if (command === "effect" && action === "record") {
    emit(await store.recordEffect(await readStructuredPayload(args, rest)));
  } else if (command === "impact" && action === "start") {
    const payload = await readStructuredPayload(args, rest);
    emit(await store.startMemoryImpact(
      args.get("--tenant-id", payload.tenant_id || "default"),
      payload,
      process.env.USER || "local-user"
    ));
  } else if (command === "impact" && action === "report") {
    const externalRunId = rest[0];
    if (!externalRunId) throw new Error("impact report requires external-run-id");
    const payload = await readStructuredPayload(args, rest.slice(1));
    emit(await store.reportMemoryImpactExecution(
      args.get("--tenant-id", payload.tenant_id || "default"),
      externalRunId,
      payload,
      process.env.USER || "local-user"
    ));
  } else if (command === "impact" && action === "summary") {
    emit(await store.memoryImpactSummary(args.get("--tenant-id", "default"), {
      project_id: args.get("--project-id"),
      from: Number(args.get("--from")) || undefined,
      to: Number(args.get("--to")) || undefined
    }));
  } else if (command === "failure-pattern" && action === "list") {
    emit(await store.listFailurePatterns(args.get("--tenant-id", "default"), { projectId: args.get("--project-id") }));
  } else if (command === "failure-pattern" && action === "create") {
    const payload = await readStructuredPayload(args, rest);
    emit(await store.createFailurePattern(args.get("--tenant-id", payload.tenant_id || "default"), payload));
  } else if (command === "failure-pattern" && action === "update") {
    const patternId = rest[0];
    if (!patternId) throw new Error("failure-pattern update requires pattern-id");
    const payload = await readStructuredPayload(args, rest.slice(1));
    emit(await store.updateFailurePattern(args.get("--tenant-id", payload.tenant_id || "default"), patternId, payload));
  } else if (command === "telemetry" && action === "sync") {
    emit(await store.syncTelemetryOutbox({
      apiBase: process.env.ORGBRAIN_API_URL || process.env.ORGBRAIN_API_BASE,
      apiKey: process.env.ORGBRAIN_API_KEY,
      limit: Number(args.get("--limit", "100"))
    }));
  } else if (command === "metrics" && action === "memory-impact") {
    emit(await store.memoryImpactReport(args.get("--tenant-id", "default"), {
      source_type: args.get("--source-type"),
      source_id: args.get("--source-id"),
      business_category_id: args.get("--business-category-id"),
      work_type: args.get("--work-type"),
      day: args.get("--day"),
      group_by: args.get("--group-by")
    }));
  } else if (command === "pack" && action === "list") {
    emit(await listLocalDomainPacks(store, args.get("--tenant-id", "default")));
  } else if (command === "pack" && action === "install") {
    const manifest = validateDomainPackManifest(await readDomainPackManifest(rest[0] || args.get("--from")));
    emit(await installLocalDomainPack(store, args.get("--tenant-id", "default"), manifest));
  } else if (command === "pack" && action === "validate") {
    const manifest = validateDomainPackManifest(await readDomainPackManifest(rest[0] || args.get("--from")));
    emit({ valid: true, pack_id: manifest.pack_id, version: manifest.version, recall_profile: manifest.recall_profile });
  } else if (command === "metric" && action === "snapshot" && rest[0] === "ingest") {
    const payload = await readStructuredPayload(args, rest.slice(1));
    emit(await ingestLocalMetricSnapshot(store, args.get("--tenant-id", payload.tenant_id || "default"), payload));
  } else if (command === "recall" && action === "preview") {
    const payload = await readStructuredPayload(args, []);
    emit(await previewLocalDomainRecall(store, {
      ...payload,
      tenant_id: args.get("--tenant-id", payload.tenant_id || "default"),
      project_id: args.get("--project-id", payload.project_id),
      prompt: rest.join(" ") || payload.prompt || payload.query
    }));
  } else if (command === "recall" && action === "feedback") {
    const payload = await readStructuredPayload(args, rest);
    emit(await recordLocalDomainRecallFeedback(store, { ...payload, tenant_id: args.get("--tenant-id", payload.tenant_id || "default") }));
  } else if (command === "portable" && action === "export") {
    const archive = await exportPortableArchive(store, { tenant_id: args.get("--tenant-id", "default") });
    const output = args.get("--output");
    if (output) {
      await writeOutput(output, archive.jsonl);
      emit({ output: resolve(output), record_count: archive.footer.record_count, content_digest: archive.footer.content_digest });
    } else process.stdout.write(archive.jsonl);
  } else if (command === "portable" && action === "import") {
    const jsonl = await readStdin();
    if (!jsonl) throw new Error("portable import requires a JSONL archive on stdin");
    const input = { tenant_id: args.get("--tenant-id") };
    emit(args.flags.has("--apply") ? await applyPortableImport(store, jsonl, input) : await planPortableImport(store, jsonl, input));
  } else if (command === "portable" && action === "promote") {
    emit(await promoteCloudAuthority(store, { tenant_id: args.get("--tenant-id", "default"), archive_digest: args.get("--archive-digest") }));
  } else if (command === "index" && action === "rebuild") {
    await store.rebuildIndex();
    emit({ ok: true, ...(await store.verify()) });
  } else if (command === "index" && action === "rebuild-dense") {
    emit(await store.rebuildDenseEmbeddings({
      tenant_id: args.get("--tenant-id", "default"),
      project_id: args.get("--project-id", null)
    }));
  } else if (command === "backup" && action === "create") {
    const defaultPath = join(dirname(store.dbPath), "backups", `memory-${new Date().toISOString().replaceAll(":", "-")}.sqlite`);
    emit(await store.createBackup(args.get("--output", defaultPath)));
  } else if (command === "backup" && action === "verify") {
    const source = args.get("--from");
    if (!source) throw new Error("backup verify requires --from");
    emit(await store.verifyBackup(source));
  } else if (command === "backup" && action === "restore") {
    const source = args.get("--from");
    if (!source) throw new Error("backup restore requires --from");
    emit(await store.restoreBackup(source));
  } else if (command === "migrate") {
    const source = args.get("--from");
    if (!source) throw new Error("migrate requires --from");
    emit(await store.importLegacy(source));
  } else if (command === "serve") {
    await serve(store, args);
  } else if (command === "mcp") {
    const {
      LOCAL_MCP_COMPAT_PROTOCOL_VERSION,
      startLocalMcp
    } = await import("./local-mcp.mjs");
    const compat = args.get("--compat", null);
    const legacyUntil = args.get("--legacy-until", null);
    if (compat && compat !== LOCAL_MCP_COMPAT_PROTOCOL_VERSION) {
      throw new Error(`--compat must be ${LOCAL_MCP_COMPAT_PROTOCOL_VERSION}`);
    }
    if (Boolean(compat) !== Boolean(legacyUntil)) {
      throw new Error("--compat and --legacy-until must be provided together");
    }
    await startLocalMcp(store, {
      compatibility: Boolean(compat),
      legacyUntil,
      toolProfile: args.get("--tool-profile", "default")
    });
  } else if (command === "event" && action === "ingest") {
    const source = rest[0];
    if (!source) throw new Error("event ingest requires an agent source");
    const payload = rest.slice(1).join(" ") || await readStdin();
    const { ingestHookEvent } = await import("./hook-memory-bridge.mjs");
    await ingestHookEvent(source, payload);
  } else if (command === "hook" && (action === "codex-context" || action === "claude-context")) {
    const { buildCodexMemoryContext } = await import("./codex-memory-context.mjs");
    const { loadEnvFallbacks } = await import("./hook-memory-bridge.mjs");
    await loadEnvFallbacks();
    const payloadText = await readStdin();
    let activityPayload = payloadText;
    try { activityPayload = payloadText ? JSON.parse(payloadText) : {}; } catch {}
    await recordHookActivity(
      store,
      action,
      activityPayload,
      process.env.ORGBRAIN_TENANT_ID || "default",
      activityPayload?.project_id ?? null
    );
    let result = await buildCodexMemoryContext(payloadText);
    try {
      const { WikiService } = await import("./lib/wiki-service.mjs");
      const { wikiMaintenanceContext } = await import("./lib/wiki-maintenance.mjs");
      const wiki = await wikiMaintenanceContext(new WikiService(), typeof activityPayload === "object" ? activityPayload : {});
      if (wiki.context) {
        result ||= { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "" } };
        result.hookSpecificOutput.additionalContext = [result.hookSpecificOutput.additionalContext, wiki.context].filter(Boolean).join("\n\n");
      }
    } catch { /* Optional Wiki failures must not interrupt memory hooks. */ }
    if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (command === "hook" && action === "cursor-context") {
    const { flushHookCaptureOutbox, loadEnvFallbacks, resolveMcpConfig } = await import("./hook-memory-bridge.mjs");
    await loadEnvFallbacks();
    const payloadText = await readStdin();
    let activityPayload = payloadText;
    try { activityPayload = payloadText ? JSON.parse(payloadText) : {}; } catch {}
    await recordHookActivity(
      store,
      action,
      activityPayload,
      process.env.ORGBRAIN_TENANT_ID || "default",
      activityPayload?.project_id ?? null
    );
    const config = resolveMcpConfig();
    if (config.complete) await flushHookCaptureOutbox(config, 100).catch(() => undefined);
    process.stdout.write("{}\n");
  } else if (command === "hook" && ["codex-stop", "claude-stop", "cursor-stop"].includes(action)) {
    const { ingestHookEvent, loadEnvFallbacks } = await import("./hook-memory-bridge.mjs");
    const { formatMemoryConfirmationQuestionsForDisplay } = await import("./lib/memory-confirmation-hints.mjs");
    await loadEnvFallbacks();
    const source = action === "codex-stop" ? "codex-stop" : action.replace(/-stop$/u, "");
    const payloadText = await readStdin();
    let activityPayload = payloadText;
    try { activityPayload = payloadText ? JSON.parse(payloadText) : {}; } catch {}
    await recordHookActivity(
      store,
      action,
      activityPayload,
      process.env.ORGBRAIN_TENANT_ID || "default",
      activityPayload?.project_id ?? null
    );
    const result = await ingestHookEvent(source, payloadText, { emit: false });
    const output = action === "codex-stop" && result.confirmation_continuation === true
      ? {
        decision: "block",
        reason: [
          "OrgBrainに保存確認待ちの候補があります。このターンを継続し、以下の質問を通常のassistant本文でそのまま1回だけ表示して、ユーザーの回答を待ってください。request_user_input等の質問ツールは使わないでください。質問の前後に内部処理の説明や、候補を保留したという代替文を付けないでください。ユーザーが明示的に保存を選ぶまでは保存済みと扱わないでください。",
          formatMemoryConfirmationQuestionsForDisplay(result.confirmation_questions)
        ].join("\n")
      }
      : {};
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } else if (command === "hook" && action === "flush") {
    const { flushHookCaptureOutbox, loadEnvFallbacks, resolveMcpConfig } = await import("./hook-memory-bridge.mjs");
    await loadEnvFallbacks();
    const config = resolveMcpConfig();
    if (config.complete) await flushHookCaptureOutbox(config, 100).catch(() => undefined);
    process.stdout.write("{}\n");
  } else if (command === "hook" && ["codex-pre-tool", "codex-post-tool", "codex-pre-compact"].includes(action)) {
    const { loadEnvFallbacks, queueMemoryConfirmationCandidates } = await import("./hook-memory-bridge.mjs");
    const { buildPlanDecisionMemoryConfirmationCandidates } = await import("./lib/memory-candidate-admission.mjs");
    const {
      TaskCommitmentStore,
      guardCodexQuestion,
      hasTaskIdentity,
      taskKeyFromHookPayload
    } = await import("./lib/task-commitment-store.mjs");
    await loadEnvFallbacks();
    const payloadText = await readStdin();
    let payload = {};
    try {
      payload = payloadText ? JSON.parse(payloadText) : {};
    } catch {
      process.stdout.write("{}\n");
      return;
    }
    const commitmentStore = new TaskCommitmentStore(process.env.ORGBRAIN_LOCAL_DB || DEFAULT_LOCAL_DB);
    const { loadWorkspaceConfig, resolveWorkspaceMapping, workspacesFileFromEnv } = await import("./lib/workspace-config.mjs");
    const mapping = await resolveWorkspaceMapping(await loadWorkspaceConfig(workspacesFileFromEnv()), payload.cwd || process.cwd());
    const tenantId = mapping.entry?.tenant_id || process.env.ORGBRAIN_TENANT_ID || "default";
    if (mapping.entry) payload.project_id = mapping.entry.project_id;
    const attemptHookProjects = String(process.env.ORGBRAIN_ATTEMPT_HOOK_PROJECTS || "")
      .split(",").map((item) => item.trim()).filter(Boolean);
    const attemptHookEnabled = payload.project_id && attemptHookProjects.includes(payload.project_id);
    await recordHookActivity(store, action, payload, tenantId, payload.project_id ?? null);
    if (action === "codex-pre-tool") {
      if (attemptHookEnabled) {
        const { preflightHookAction } = await import("./lib/action-attempt-hook.mjs");
        const attemptDecision = await preflightHookAction(payload, store, tenantId, payload.project_id).catch(() => ({ decision: "warn", reason: "attempt_preflight_unavailable" }));
        if (attemptDecision?.decision === "block") {
          process.stdout.write(`${JSON.stringify({ hookSpecificOutput: {
            hookEventName: "PreToolUse", permissionDecision: "deny",
            permissionDecisionReason: `OrgBrain: ${attemptDecision.reason}; evidence=${attemptDecision.prior_attempts?.[0]?.evidence?.[0]?.ref_id ?? "unknown"}`,
            additionalContext: attemptDecision.reason === 'verified_same_condition_failure'
              ? "同じ条件で確認済みの失敗です。実行条件を変更した別案を検討してください。"
              : `過去に失敗した操作の無条件な再実行を止めました。根拠を確認し、修正内容や再試行する理由を明示してください。${attemptDecision.retry_context
                ? ` 正当な再試行には orgbrain_action_preflight へ ${JSON.stringify({...attemptDecision.retry_context,retry_once:true})} と具体的な change_hypothesis を渡してください。再試行は1操作ずつ実行してください。許可は同じ作業・操作・条件の1回だけ、10分以内に有効です。外部操作の承認は別途必要です。`
                : ' 作業IDを確認してから再試行を判断してください。'}`
          } })}\n`);
          return;
        }
        if (attemptDecision?.decision === "warn") {
          process.stdout.write(`${JSON.stringify({ hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: `OrgBrain action preflight: ${attemptDecision.reason}. Check prior evidence before retrying; an opaque operation cannot be certified as new.`
          } })}\n`);
          return;
        }
      }
      const decision = await guardCodexQuestion(payload, commitmentStore, tenantId);
      const configuredMode = String(process.env.ORGBRAIN_MEMORY_COMMITMENTS_MODE || "on").trim().toLowerCase();
      const mode = ["off", "shadow", "on"].includes(configuredMode) ? configuredMode : "on";
      if (!decision.allow && mode === "on") {
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: "This request_user_input question is already answered by a confirmed task commitment.",
            additionalContext: `Reuse decision_key=${decision.commitment?.decision_key}; answer=${decision.commitment?.answer?.label ?? "(stored answer)"}. Ask again only if the user explicitly requests a change.`
          }
        })}\n`);
      } else if ((!decision.allow && mode === "shadow") || decision.warning) {
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            additionalContext: decision.warning
              ? `A confirmed task commitment is semantically similar to this question. Check it before asking: decision_key=${decision.warning.decision_key}; answer=${decision.warning.answer?.label ?? "(stored answer)"}.`
              : `A confirmed task commitment matches this question, but the commitment guard is in shadow mode: decision_key=${decision.commitment?.decision_key}; answer=${decision.commitment?.answer?.label ?? "(stored answer)"}.`
          }
        })}\n`);
      } else {
        process.stdout.write("{}\n");
      }
    } else if (action === "codex-post-tool") {
      const attemptResult = attemptHookEnabled
        ? await import("./lib/action-attempt-hook.mjs")
          .then(({ recordHookActionResult }) => recordHookActionResult(payload, store, tenantId, payload.project_id))
          .catch(() => ({ recorded: false, reason: "attempt_record_unavailable" }))
        : null;
      const result = await commitmentStore.ingestToolResult(payload, tenantId);
      const learningMode = String(mapping.entry?.memory_learning_mode ?? "off").trim().toLowerCase();
      const localHookCaptureEnabled = process.env.ORGBRAIN_LOCAL_HOOK_CAPTURE !== "false";
      if (localHookCaptureEnabled && learningMode === 'eager' && !resolveMemoryMode().cloudMemoryEnabled && mapping.entry?.project_id) {
        const { persistAnsweredQuestionDecisions } = await import('./lib/question-answer-memory.mjs');
        result.question_answer_memories = await persistAnsweredQuestionDecisions(store,
          result.commitments.map(item => item.commitment), { enabled: true, tenantId,
            projectId: mapping.entry.project_id, workType: mapping.entry.default_work_type,
            sensitivePolicy: mapping.entry.sensitive_memory });
        result.pending_question = await commitmentStore.rememberAsyncQuestions(payload, tenantId);
      }
      if (localHookCaptureEnabled && result.commitments?.length > 0 && ["confirm", "on", "shadow"].includes(learningMode)) {
        // ingestToolResult returns upsert receipts; the candidate builder needs
        // the committed task records themselves (the nested `commitment`).
        const taskCommitments = result.commitments.map((item) => item?.commitment ?? item);
        const memoryCandidates = buildPlanDecisionMemoryConfirmationCandidates(taskCommitments, {
          projectId: payload.project_id ?? mapping.entry?.project_id ?? null,
          sensitivePolicy: mapping.entry?.sensitive_memory ?? { mode: "deny", allowed_principals: [] }
        });
        if (memoryCandidates.length > 0) {
          result.memory_confirmation_queue = await queueMemoryConfirmationCandidates({
            tenantId,
            projectId: payload.project_id ?? mapping.entry?.project_id ?? null,
            taskPayload: payload,
            candidates: memoryCandidates
          });
        }
      }
      const { memoryUseActionContext } = await import('./lib/memory-use-action-context.mjs');
      const useContext = await memoryUseActionContext(store, { payload, tenantId,
        projectId: mapping.entry?.project_id, taskId: hasTaskIdentity(payload) ? taskKeyFromHookPayload(payload) : null });
      process.stdout.write(`${JSON.stringify({ ok: true, ...result, ...(attemptResult ? { attempt: attemptResult } : {}), ...useContext })}\n`);
    } else {
      if (!hasTaskIdentity(payload)) {
        process.stdout.write('{"ok":true,"skipped":"task_identity_missing"}\n');
        return;
      }
      const taskKey = taskKeyFromHookPayload(payload);
      const projectId = payload.project_id ?? (typeof payload.cwd === "string" ? payload.cwd.split(/[\\/]/u).filter(Boolean).at(-1) : null);
      const commitments = await commitmentStore.list({ tenantId, projectId, taskKey });
      const result = await commitmentStore.checkpoint({
        tenantId,
        projectId,
        taskKey,
        payload: {
          commitments,
          commitment_keys: commitments.map((item) => item.decision_key)
        }
      });
      process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    }
  } else if (command === "maintenance") {
    const { runPersonalMaintenanceCommand } = await import("./personal-maintenance.mjs");
    emit(await runPersonalMaintenanceCommand(action, args));
  } else if (command === "autonomy") {
    const { runAutonomyCommand } = await import("./autonomy.mjs");
    emit(await runAutonomyCommand(action, args));
  } else if (command === "cf") {
    const { runCloudCommand } = await import("./cloud-operations.mjs");
    const result = await runCloudCommand(action, args);
    emit(commandWarnings.length ? { ...result, warnings: commandWarnings } : result);
    if (!result.ok) process.exitCode = 1;
  } else if (command === "connector") {
    if (action === "inventory") {
      const { connectorInventory } = await import("./lib/connector-inventory.mjs");
      emit(await connectorInventory({
        store,
        homeDir: homedir(),
        tenantId: args.get("--tenant-id", "default"),
        projectId: args.get("--project-id", null)
      }));
    } else {
      const { runConnectorCommand } = await import("./connector-setup.mjs");
      emit(await runConnectorCommand(action, rest, args));
    }
  } else {
    printHelp();
    process.exitCode = 1;
  }
}

loadBundledJudgmentSettings({ buildInfo: CLI_BUILD_INFO, bundleUrl: import.meta.url }).then(main).catch((error) => {
  console.error(hookErrorLine(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
