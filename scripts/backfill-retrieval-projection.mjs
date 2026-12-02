#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const USAGE = `Usage: node scripts/backfill-retrieval-projection.mjs --base-url URL --tenant TENANT
  [--project ID] [--limit 1..50] [--max-batches N] [--delay-ms MS] [--cursor ID]
  [--dry-run | --execute]

Dry-run checks operations status. Execute repairs unprojected or degraded v4 memories
in bounded batches. Rerun with the reported nextCursor to resume.
Authentication: ORGBRAIN_API_KEY and/or CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET.`;

function numberOption(value, name, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`Invalid --${name}`);
  }
  return number;
}

function baseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid --base-url is required");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("--base-url must be an HTTPS origin or a loopback HTTP origin");
  }
  return url;
}

function authHeaders(env) {
  const apiKey = env.ORGBRAIN_API_KEY;
  const accessId = env.CF_ACCESS_CLIENT_ID;
  const accessSecret = env.CF_ACCESS_CLIENT_SECRET;
  if (Boolean(accessId) !== Boolean(accessSecret)) throw new Error("Both Cloudflare Access credentials are required");
  if (!apiKey && !accessId) throw new Error("Set ORGBRAIN_API_KEY or Cloudflare Access credentials");
  try {
    const headers = new Headers();
    if (apiKey) headers.set("x-api-key", apiKey);
    if (accessId) {
      headers.set("cf-access-client-id", accessId);
      headers.set("cf-access-client-secret", accessSecret);
    }
    return headers;
  } catch {
    throw new Error("An authentication environment variable is invalid");
  }
}

async function requestData(fetch, url, init, label) {
  let response;
  try {
    response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(120_000) });
  } catch {
    throw new Error(`${label} request failed`);
  }
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
  const payload = await response.json().catch(() => null);
  if (payload?.ok !== true || !payload.data || typeof payload.data !== "object" || Array.isArray(payload.data)) {
    throw new Error(`${label} returned an invalid response`);
  }
  return payload.data;
}

export async function runBackfill(argv, { env = process.env, fetch = globalThis.fetch, log = console.log } = {}) {
  let options;
  try {
    ({ values: options } = parseArgs({ args: argv, options: {
      "base-url": { type: "string" },
      tenant: { type: "string" },
      project: { type: "string" },
      limit: { type: "string", default: "10" },
      "max-batches": { type: "string", default: "10" },
      "delay-ms": { type: "string", default: "1000" },
      cursor: { type: "string", default: "" },
      "dry-run": { type: "boolean" },
      execute: { type: "boolean" },
      help: { type: "boolean" }
    } }));
  } catch {
    throw new Error("Invalid arguments. See --help");
  }
  if (options.help) {
    log(USAGE);
    return;
  }
  if (options["dry-run"] && options.execute) throw new Error("Choose either --dry-run or --execute");
  if (!options.tenant?.trim() || options.project !== undefined && !options.project.trim()) {
    throw new Error("A nonempty --tenant and, if supplied, --project are required");
  }
  const base = baseUrl(options["base-url"]);
  const limit = numberOption(options.limit, "limit", 1, 50);
  const maxBatches = numberOption(options["max-batches"], "max-batches", 1);
  const delayMs = numberOption(options["delay-ms"], "delay-ms", 0, 2_147_483_647);
  const headers = authHeaders(env);
  const statusUrl = new URL("/v1/ops/status", base);
  statusUrl.searchParams.set("tenant_id", options.tenant.trim());
  const status = await requestData(fetch, statusUrl, { method: "GET", headers }, "Operations status");
  const repairSupported = status.retrieval?.v4_repair_backfill_supported === true;
  if (!options.execute) {
    log(JSON.stringify({ mode: "dry-run", status: "reachable", repairSupported, limit, maxBatches, delayMs }));
    return { batches: 0, done: false };
  }
  if (!repairSupported) throw new Error("Operations status did not advertise targeted v4 backfill support");

  const endpoint = new URL("/v1/retrieval-index/v4/backfill", base);
  const postHeaders = new Headers(headers);
  postHeaders.set("content-type", "application/json");
  const credentials = [...headers.values()];
  let cursor = options.cursor;
  let processed = 0;
  let done = false;
  let batches = 0;
  while (batches < maxBatches && !done) {
    const result = await requestData(fetch, endpoint, {
      method: "POST", headers: postHeaders,
      body: JSON.stringify({
        tenant_id: options.tenant.trim(),
        project_id: options.project?.trim() ?? null,
        cursor, limit, repair_only: true
      })
    }, "Backfill");
    const next = result.next_cursor;
    if (typeof result.done !== "boolean" || !Number.isSafeInteger(result.processed_memories) ||
        result.processed_memories < 0 || result.processed_memories > limit ||
        (next !== null && (typeof next !== "string" || credentials.some((secret) => secret && next.includes(secret)))) ||
        (!result.done && (!next || next <= cursor))) {
      throw new Error("Backfill returned invalid progress");
    }
    done = result.done;
    cursor = next ?? "";
    processed += result.processed_memories;
    batches += 1;
    log(JSON.stringify({ batches, processed, done, nextCursor: next }));
    if (batches < maxBatches && !done && delayMs > 0) await delay(delayMs);
  }
  return { batches, processed, done, nextCursor: cursor || null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runBackfill(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
