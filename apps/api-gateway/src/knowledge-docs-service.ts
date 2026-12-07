import { allTenantVisibility, startAllTenantSearch, finishAllTenantSearch, mergeTenantRanks } from "./all-tenant-search";
import { screenMemoryCaptureText } from "./memory-screening-service";
import { parseRequiredString, parseLimitParam } from "./request-value-utils";
import {
  buildKnowledgeFtsQuery,
  dedupeSummaryDocs,
  stripR2RefPrefix,
  deriveParentMocCandidates,
  HttpError,
  KNOWLEDGE_CONTEXT_LIMITS,
  KNOWLEDGE_DOC_FTS_BODY_LIMIT,
  KNOWLEDGE_DOC_INLINE_BODY_LIMIT,
  normalizeDocKind,
  normalizeDocScope,
  normalizeDocSlug,
  normalizeOptionalString,
  normalizeStringArray,
  parseKnowledgeMarkdown,
  renderKnowledgeMarkdown,
  ulid,
  type KnowledgeDocFrontmatter,
  type KnowledgeDocKind,
  type KnowledgeDocScope,
  type KnowledgeLinkRelation
} from "@org-brain/shared";
import { buildAuthzContext, loadReadableResourceIds } from "./authz-service";
import { ensureAccessPolicy } from "./access-policy-service";
import type { Env } from "./types";

type UpsertKnowledgeDocRequest = {
  tenant_id?: string;
  scope: KnowledgeDocScope;
  kind: KnowledgeDocKind;
  title: string;
  slug: string;
  markdown: string;
  visibility?: "tenant" | "restricted";
};

type SearchKnowledgeDocsRequest = {
  tenant_id?: string;
  q?: string;
  scope?: KnowledgeDocScope[];
  limit?: number;
};

type KnowledgeDocRow = {
  id: string;
  tenant_id: string;
  scope: KnowledgeDocScope;
  kind: KnowledgeDocKind;
  title: string;
  slug: string;
  summary: string | null;
  tags: string | null;
  frontmatter: string | null;
  body_text: string | null;
  artifact_ref: string | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  visibility?: string | null;
  owner_principal?: string | null;
};

type KnowledgeDocLookupRow = {
  id: string;
  slug: string;
  created_at: number;
};

type KnowledgeDocLinkRow = KnowledgeDocRow & {
  relation: KnowledgeLinkRelation;
};

type StoredDocSummary = {
  tenant_id: string;
  id: string;
  slug: string;
  scope: KnowledgeDocScope;
  kind: KnowledgeDocKind;
  title: string;
  summary: string | null;
  tags: string[];
  stability?: string;
  updated_at_frontmatter?: string;
  owner?: string;
  created_at: number;
  updated_at: number;
  body_storage: "inline" | "r2";
  visibility: "tenant" | "restricted";
  owner_principal: string | null;
};

type StoredDocDetail = StoredDocSummary & {
  frontmatter: KnowledgeDocFrontmatter;
  artifact_ref: string | null;
};

type StoredDocLink = {
  relation: KnowledgeLinkRelation;
  doc: StoredDocSummary;
};

function parseTenantId(raw: unknown): string {
  if (raw === undefined || raw === null) return "default";
  return parseRequiredString(raw, "tenant_id", 128);
}

function parseUpsertKnowledgeDocRequest(raw: unknown): {
  tenantId: string;
  scope: KnowledgeDocScope;
  kind: KnowledgeDocKind;
  title: string;
  slug: string;
  markdown: string;
  visibility: "tenant" | "restricted";
} {
  if (!raw || typeof raw !== "object") {
    throw new HttpError(400, "invalid_payload", "request body must be an object");
  }

  const body = raw as UpsertKnowledgeDocRequest;
  const tenantId = parseTenantId(body.tenant_id);
  const title = parseRequiredString(body.title, "title", 200);
  const slug = normalizeDocSlug(parseRequiredString(body.slug, "slug", 300));
  const markdown = parseRequiredString(body.markdown, "markdown", 200_000);

  return {
    tenantId,
    scope: normalizeDocScope(body.scope, "scope"),
    kind: normalizeDocKind(body.kind, "kind"),
    title,
    slug,
    markdown,
    visibility: body.visibility === "restricted" ? "restricted" : "tenant"
  };
}

function parseSearchKnowledgeDocsRequest(raw: unknown): {
  tenantId: string;
  q: string;
  scopes: KnowledgeDocScope[];
  projectId: string | null;
  limit: number;
} {
  if (!raw || typeof raw !== "object") {
    throw new HttpError(400, "invalid_payload", "request body must be an object");
  }

  const body = raw as SearchKnowledgeDocsRequest;
  const tenantId = parseTenantId(body.tenant_id);
  const q = typeof body.q === "string" ? body.q.trim() : "";
  const scopes = (body.scope ?? []).map((scope) => normalizeDocScope(scope, "scope"));
  const limit =
    parseLimitParam(body.limit, { field: "limit", min: 1, max: 50, fallback: 10 });

  const project = (raw as {project_id?: unknown}).project_id;
  const projectId = typeof project === "string" && project.trim() ? project.trim() : null;
  return { tenantId, q, scopes, limit, projectId };
}

function parseTagsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function parseFrontmatterJson(raw: string | null): KnowledgeDocFrontmatter {
  if (!raw) {
    throw new HttpError(500, "corrupt_doc", "knowledge doc frontmatter is missing");
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("frontmatter must be a JSON object");
    }
    const record = parsed as Record<string, unknown>;
    return {
      ...record,
      id: parseRequiredString(record.id, "frontmatter.id", 200),
      title: parseRequiredString(record.title, "frontmatter.title", 200),
      scope: normalizeDocScope(record.scope, "frontmatter.scope"),
      kind: normalizeDocKind(record.kind, "frontmatter.kind"),
      tags: normalizeStringArray(record.tags, "frontmatter.tags"),
      stability: parseRequiredString(record.stability, "frontmatter.stability", 64),
      updated_at: parseRequiredString(record.updated_at, "frontmatter.updated_at", 64),
      owner: normalizeOptionalString(record.owner, "frontmatter.owner", 128),
      related: normalizeStringArray(record.related, "frontmatter.related"),
      capability: normalizeOptionalString(record.capability, "frontmatter.capability", 128),
      workflow: normalizeOptionalString(record.workflow, "frontmatter.workflow", 128),
      department: normalizeOptionalString(record.department, "frontmatter.department", 128),
      project: normalizeOptionalString(record.project, "frontmatter.project", 128),
      summary: normalizeOptionalString(record.summary, "frontmatter.summary", 1000)
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      500,
      "corrupt_doc",
      `knowledge doc frontmatter could not be read: ${error instanceof Error ? error.message : "unknown error"}`
    );
  }
}

function rowToSummary(row: KnowledgeDocRow): StoredDocSummary {
  const frontmatter = parseFrontmatterJson(row.frontmatter);
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    slug: row.slug,
    scope: row.scope,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    tags: parseTagsJson(row.tags),
    stability: frontmatter.stability,
    updated_at_frontmatter: frontmatter.updated_at,
    owner: frontmatter.owner,
    created_at: row.created_at,
    updated_at: row.updated_at,
    body_storage: row.artifact_ref ? "r2" : "inline",
    visibility: row.visibility === "restricted" ? "restricted" : "tenant",
    owner_principal: row.owner_principal ?? null
  };
}

function rowToDetail(row: KnowledgeDocRow): StoredDocDetail {
  const summary = rowToSummary(row);
  return {
    ...summary,
    frontmatter: parseFrontmatterJson(row.frontmatter),
    artifact_ref: row.artifact_ref
  };
}

function knowledgeDocArtifactRef(tenantId: string, docId: string): string {
  return `r2://tenants/${tenantId}/knowledge-docs/${docId}/content.md`;
}

function buildBodyExcerpt(body: string): string {
  return body.slice(0, KNOWLEDGE_DOC_FTS_BODY_LIMIT);
}

async function findKnowledgeDocBySlug(env: Env, tenantId: string, slug: string) {
  return env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, scope, kind, title, slug, summary, tags, frontmatter, body_text, artifact_ref, created_at, updated_at, deleted_at,
            visibility, owner_principal
     FROM knowledge_docs
     WHERE tenant_id = ? AND slug = ? AND deleted_at IS NULL`
  )
    .bind(tenantId, slug)
    .first<KnowledgeDocRow>();
}

async function findKnowledgeDocById(env: Env, tenantId: string, id: string) {
  return env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, scope, kind, title, slug, summary, tags, frontmatter, body_text, artifact_ref, created_at, updated_at, deleted_at,
            visibility, owner_principal
     FROM knowledge_docs
     WHERE tenant_id = ? AND id = ? AND deleted_at IS NULL`
  )
    .bind(tenantId, id)
    .first<KnowledgeDocRow>();
}

async function listTenantKnowledgeDocLookups(env: Env, tenantId: string) {
  const result = await env.OPEN_BRAIN_DB.prepare(
    `SELECT id, slug, created_at
     FROM knowledge_docs
     WHERE tenant_id = ? AND deleted_at IS NULL`
  )
    .bind(tenantId)
    .all<KnowledgeDocLookupRow>();

  return result.results;
}

async function listTenantKnowledgeDocRows(env: Env, tenantId: string) {
  const result = await env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, scope, kind, title, slug, summary, tags, frontmatter, body_text, artifact_ref, created_at, updated_at, deleted_at,
            visibility, owner_principal
     FROM knowledge_docs
     WHERE tenant_id = ? AND deleted_at IS NULL`
  )
    .bind(tenantId)
    .all<KnowledgeDocRow>();

  return result.results;
}

async function readKnowledgeDocMarkdown(env: Env, row: KnowledgeDocRow): Promise<string> {
  if (row.artifact_ref) {
    const key = stripR2RefPrefix(row.artifact_ref);
    const object = await env.OPEN_BRAIN_BUCKET.get(key);
    if (!object) {
      throw new HttpError(500, "artifact_missing", `knowledge doc artifact missing: ${row.artifact_ref}`);
    }
    return object.text();
  }

  return renderKnowledgeMarkdown(parseFrontmatterJson(row.frontmatter), row.body_text ?? "");
}

async function replaceKnowledgeDocFts(
  env: Env,
  tenantId: string,
  docId: string,
  title: string,
  summary: string,
  tags: string[],
  bodyText: string
) {
  await env.OPEN_BRAIN_DB.batch([
    env.OPEN_BRAIN_DB.prepare("DELETE FROM knowledge_docs_fts WHERE doc_id = ? AND tenant_id = ?").bind(docId, tenantId),
    env.OPEN_BRAIN_DB.prepare(
      "INSERT INTO knowledge_docs_fts(doc_id, tenant_id, title, summary, tags, body_text) VALUES(?,?,?,?,?,?)"
    ).bind(docId, tenantId, title, summary, tags.join(" "), bodyText)
  ]);
}

type PrincipalOptions = import("@org-brain/contracts").KnowledgeDocPrincipalOptions;

async function filterReadableKnowledgeRows<T extends KnowledgeDocRow>(
  env: Env,
  tenantId: string,
  rows: T[],
  options: PrincipalOptions = {}
): Promise<T[]> {
  if (tenantId === "all") {
    const ids = rows.map((row) => row.id);
    if (!ids.length) return [];
    const readable = await env.OPEN_BRAIN_DB.prepare(
      `SELECT d.id FROM knowledge_docs d WHERE d.id IN (${ids.map(() => "?").join(",")}) AND ${allTenantVisibility("doc", "d")}`
    ).bind(...ids).all<{ id: string }>();
    const allowed = new Set(readable.results.map((row) => row.id));
    return rows.filter((row) => allowed.has(row.id));
  }
  const principal = options.principal?.trim();
  if (!principal) return rows;
  const restricted = rows.filter((row) => row.visibility === "restricted");
  if (restricted.length === 0) return rows;
  const authz = await buildAuthzContext(env, tenantId, principal);
  const allowedRestrictedIds = await loadReadableResourceIds(env, {
    tenantId,
    resourceType: "knowledge_doc",
    resourceIds: restricted.map((row) => row.id),
    authz
  });
  return rows.filter((row) => row.visibility !== "restricted" || allowedRestrictedIds.has(row.id));
}

async function assertCanReadKnowledgeDoc(
  env: Env,
  tenantId: string,
  row: KnowledgeDocRow,
  options: PrincipalOptions = {}
): Promise<void> {
  const visible = await filterReadableKnowledgeRows(env, tenantId, [row], options);
  if (visible.length === 0) throw new HttpError(403, "forbidden", "knowledge doc is restricted");
}

async function listOutgoingKnowledgeLinks(env: Env, tenantId: string, docId: string, limit = 20, options: PrincipalOptions = {}) {
  const result = await env.OPEN_BRAIN_DB.prepare(
    `SELECT d.id, d.tenant_id, d.scope, d.kind, d.title, d.slug, d.summary, d.tags, d.frontmatter, d.body_text, d.artifact_ref, d.created_at, d.updated_at, d.deleted_at,
            d.visibility, d.owner_principal, l.relation
     FROM knowledge_links l
     JOIN knowledge_docs d
       ON d.id = l.to_doc_id
      AND d.tenant_id = l.tenant_id
     WHERE l.tenant_id = ? AND l.from_doc_id = ? AND d.deleted_at IS NULL
     ORDER BY
       CASE l.relation
         WHEN 'parent' THEN 0
         WHEN 'related' THEN 1
         WHEN 'references' THEN 2
         WHEN 'requires' THEN 3
         WHEN 'child' THEN 4
         ELSE 5
       END,
       d.updated_at DESC
     LIMIT ?`
  )
    .bind(tenantId, docId, limit)
    .all<KnowledgeDocLinkRow>();

  const rows = await filterReadableKnowledgeRows(env, tenantId, result.results, options);
  return rows.map((row) => ({
    relation: row.relation,
    doc: rowToSummary(row)
  })) satisfies StoredDocLink[];
}

async function listIncomingKnowledgeLinks(env: Env, tenantId: string, docId: string, limit = 20, options: PrincipalOptions = {}) {
  const result = await env.OPEN_BRAIN_DB.prepare(
    `SELECT d.id, d.tenant_id, d.scope, d.kind, d.title, d.slug, d.summary, d.tags, d.frontmatter, d.body_text, d.artifact_ref, d.created_at, d.updated_at, d.deleted_at,
            d.visibility, d.owner_principal, l.relation
     FROM knowledge_links l
     JOIN knowledge_docs d
       ON d.id = l.from_doc_id
      AND d.tenant_id = l.tenant_id
     WHERE l.tenant_id = ? AND l.to_doc_id = ? AND d.deleted_at IS NULL
     ORDER BY d.updated_at DESC
     LIMIT ?`
  )
    .bind(tenantId, docId, limit)
    .all<KnowledgeDocLinkRow>();

  const rows = await filterReadableKnowledgeRows(env, tenantId, result.results, options);
  return rows.map((row) => ({
    relation: row.relation,
    doc: rowToSummary(row)
  })) satisfies StoredDocLink[];
}

async function rebuildKnowledgeLinks(env: Env, tenantId: string) {
  const docs = await listTenantKnowledgeDocRows(env, tenantId);
  const bySlug = new Map(docs.map((row) => [row.slug, row]));
  const seen = new Set<string>();
  const now = Date.now();
  const statements = [env.OPEN_BRAIN_DB.prepare("DELETE FROM knowledge_links WHERE tenant_id = ?").bind(tenantId)];

  const pushRelation = (fromDocId: string, toDocId: string, relation: KnowledgeLinkRelation) => {
    const key = `${fromDocId}:${toDocId}:${relation}`;
    if (fromDocId === toDocId || seen.has(key)) return;
    seen.add(key);
    statements.push(
      env.OPEN_BRAIN_DB.prepare(
        "INSERT INTO knowledge_links(id, tenant_id, from_doc_id, to_doc_id, relation, created_at) VALUES(?,?,?,?,?,?)"
      ).bind(ulid(), tenantId, fromDocId, toDocId, relation, now)
    );
  };

  for (const row of docs) {
    const frontmatter = parseFrontmatterJson(row.frontmatter);
    const relatedSlugs = new Set(frontmatter.related ?? []);
    const internalTargets =
      frontmatter._orgbrain && typeof frontmatter._orgbrain === "object"
        ? normalizeStringArray(frontmatter._orgbrain.link_targets, "_orgbrain.link_targets")
        : [];

    for (const slug of internalTargets) {
      const target = bySlug.get(normalizeDocSlug(slug));
      if (!target) continue;
      pushRelation(row.id, target.id, relatedSlugs.has(slug) ? "related" : "references");
    }

    const parent = deriveParentMocCandidates(row.slug)
      .map((candidate) => bySlug.get(candidate))
      .find((candidate): candidate is KnowledgeDocRow => Boolean(candidate && candidate.id !== row.id));

    if (parent) {
      pushRelation(row.id, parent.id, "parent");
      pushRelation(parent.id, row.id, "child");
    }
  }

  await env.OPEN_BRAIN_DB.batch(statements);
}

export async function upsertKnowledgeDoc(env: Env, rawBody: unknown, options: PrincipalOptions = {}) {
  const { tenantId, scope, kind, title, slug, markdown, visibility } = parseUpsertKnowledgeDocRequest(rawBody);
  const parsed = parseKnowledgeMarkdown(markdown, { title, scope, kind });
  if (tenantId === "all") {
    if (scope === "project" || parsed.frontmatter.project || visibility !== "tenant") {
      throw new HttpError(400, "invalid_shared_scope", "A shared document must be visible to all tenants");
    }
    screenMemoryCaptureText(title, "title");
    screenMemoryCaptureText(slug, "slug");
    screenMemoryCaptureText(markdown, "markdown");
  }
  const docId = parsed.frontmatter.id;

  const existingBySlug = await findKnowledgeDocBySlug(env, tenantId, slug);
  if (existingBySlug && existingBySlug.id !== docId) {
    throw new HttpError(409, "doc_conflict", `slug already belongs to another doc: ${slug}`);
  }

  const existingById = await findKnowledgeDocById(env, tenantId, docId);
  if (existingById && existingById.slug !== slug && existingBySlug && existingBySlug.id !== existingById.id) {
    throw new HttpError(409, "doc_conflict", `id already belongs to another slug: ${existingById.slug}`);
  }

  const existing = existingById ?? existingBySlug;
  const now = Date.now();
  const createdAt = existing?.created_at ?? now;
  const inlineBody = parsed.body.length <= KNOWLEDGE_DOC_INLINE_BODY_LIMIT ? parsed.body : buildBodyExcerpt(parsed.body);
  const tagsJson = JSON.stringify(parsed.frontmatter.tags);
  const frontmatterJson = JSON.stringify(parsed.frontmatter);
  const artifactRef = parsed.body.length <= KNOWLEDGE_DOC_INLINE_BODY_LIMIT ? null : knowledgeDocArtifactRef(tenantId, docId);

  if (artifactRef) {
    await env.OPEN_BRAIN_BUCKET.put(stripR2RefPrefix(artifactRef), parsed.markdown, {
      httpMetadata: {
        contentType: "text/markdown; charset=utf-8"
      },
      customMetadata: {
        tenant_id: tenantId,
        doc_id: docId,
        slug
      }
    });
  }

  if (existing) {
    await env.OPEN_BRAIN_DB.prepare(
      `UPDATE knowledge_docs
       SET scope = ?, kind = ?, title = ?, slug = ?, summary = ?, tags = ?, frontmatter = ?, body_text = ?, artifact_ref = ?,
           visibility = ?, owner_principal = COALESCE(owner_principal, ?), updated_at = ?, deleted_at = NULL
       WHERE tenant_id = ? AND id = ?`
    )
      .bind(
        scope,
        kind,
        title,
        slug,
        parsed.summary,
        tagsJson,
        frontmatterJson,
        inlineBody,
        artifactRef,
        visibility,
        options.principal ?? null,
        now,
        tenantId,
        docId
      )
      .run();
  } else {
    await env.OPEN_BRAIN_DB.prepare(
      `INSERT INTO knowledge_docs(
         id, tenant_id, scope, kind, title, slug, summary, tags, frontmatter, body_text, artifact_ref,
         visibility, owner_principal, created_at, updated_at, deleted_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`
    )
      .bind(
        docId,
        tenantId,
        scope,
        kind,
        title,
        slug,
        parsed.summary,
        tagsJson,
        frontmatterJson,
        inlineBody,
        artifactRef,
        visibility,
        options.principal ?? null,
        createdAt,
        now
      )
      .run();
  }

  await replaceKnowledgeDocFts(env, tenantId, docId, title, parsed.summary, parsed.frontmatter.tags, inlineBody);
  await rebuildKnowledgeLinks(env, tenantId);

  if (!artifactRef && existing?.artifact_ref) {
    await env.OPEN_BRAIN_BUCKET.delete(stripR2RefPrefix(existing.artifact_ref));
  }

  const stored = await findKnowledgeDocBySlug(env, tenantId, slug);
  if (!stored) {
    throw new HttpError(500, "doc_not_persisted", "knowledge doc could not be reloaded after save");
  }
  const ownerPrincipal = options.principal?.trim() || stored.owner_principal?.trim() || "system:knowledge";
  await ensureAccessPolicy(env, {
    tenantId,
    resourceType: "knowledge_doc",
    resourceId: docId,
    scope: visibility === "tenant" ? "tenant" : "private",
    ownerPrincipal,
    storageLocation: artifactRef ? "d1_r2" : "d1",
    actorPrincipal: ownerPrincipal
  });

  return {
    created: !existing,
    doc: rowToDetail(stored)
  };
}

export async function getKnowledgeDoc(env: Env, tenantId: string, rawSlug: string, options: PrincipalOptions = {}) {
  const slug = normalizeDocSlug(rawSlug);
  const row = await findKnowledgeDocBySlug(env, tenantId, slug);
  if (!row) {
    throw new HttpError(404, "doc_not_found", `knowledge doc not found: ${slug}`);
  }
  await assertCanReadKnowledgeDoc(env, tenantId, row, options);

  return {
    doc: rowToDetail(row),
    resolved_links: await listOutgoingKnowledgeLinks(env, tenantId, row.id, KNOWLEDGE_CONTEXT_LIMITS.direct_links, options),
    markdown: await readKnowledgeDocMarkdown(env, row)
  };
}

export async function searchKnowledgeDocs(
  env: Env, rawBody: unknown, options: PrincipalOptions & { strictProject?: boolean } = {}
) {
  const { tenantId, q, scopes, limit, projectId } = parseSearchKnowledgeDocsRequest(rawBody);
  const sharedPending = options.strictProject ? Promise.resolve([] as KnowledgeDocRow[]) : startAllTenantSearch<KnowledgeDocRow>(env, { kind: "doc", q, scopes, limit });
  const finish = async (rows: KnowledgeDocRow[]) => {
    const shared = await finishAllTenantSearch(sharedPending);
    return { tenant_id: tenantId, q, shared_search: shared.shared_search,
      results: mergeTenantRanks(rows, shared.rows, limit).map(rowToSummary) };
  };
  const ftsQuery = buildKnowledgeFtsQuery(q);
  const scopeSql = scopes.length > 0 ? ` AND d.scope IN (${scopes.map(() => "?").join(", ")})` : "";
  const projectMatch = "CASE WHEN json_valid(d.frontmatter) THEN json_extract(d.frontmatter, '$.project') = ? ELSE 0 END";
  const projectSql = options.strictProject ? `AND d.scope = 'project' AND ${projectMatch}` :
    projectId ? `AND (d.scope <> 'project' OR ${projectMatch})` : "";
  const scopeBindings = options.strictProject || projectId ? [...scopes, projectId] : scopes;
  const queryLimit = options.principal ? Math.max(limit * 4, limit) : limit;

  if (ftsQuery) {
    const result = await env.OPEN_BRAIN_DB.prepare(
      `SELECT d.id, d.tenant_id, d.scope, d.kind, d.title, d.slug, d.summary, d.tags, d.frontmatter, d.body_text, d.artifact_ref, d.created_at, d.updated_at, d.deleted_at,
              d.visibility, d.owner_principal
       FROM knowledge_docs_fts
       JOIN knowledge_docs d
         ON d.id = knowledge_docs_fts.doc_id
        AND d.tenant_id = knowledge_docs_fts.tenant_id
       WHERE knowledge_docs_fts.tenant_id = ?
         AND knowledge_docs_fts MATCH ?${scopeSql}
         AND d.deleted_at IS NULL ${projectSql}
       ORDER BY bm25(knowledge_docs_fts) ASC, d.updated_at DESC
       LIMIT ?`
    )
      .bind(tenantId, ftsQuery, ...scopeBindings, queryLimit)
      .all<KnowledgeDocRow>();
    const rows = await filterReadableKnowledgeRows(env, tenantId, result.results, options);

    return finish(rows);
  }

  const result = await env.OPEN_BRAIN_DB.prepare(
    `SELECT id, tenant_id, scope, kind, title, slug, summary, tags, frontmatter, body_text, artifact_ref, created_at, updated_at, deleted_at,
            visibility, owner_principal
     FROM knowledge_docs d
     WHERE tenant_id = ?${scopeSql}
       AND deleted_at IS NULL ${projectSql}
     ORDER BY updated_at DESC
     LIMIT ?`
  )
    .bind(tenantId, ...scopeBindings, queryLimit)
    .all<KnowledgeDocRow>();
  const rows = await filterReadableKnowledgeRows(env, tenantId, result.results, options);

  return finish(rows);
}

export async function getKnowledgeDocContext(env: Env, tenantId: string, rawSlug: string, options: PrincipalOptions = {}) {
  const slug = normalizeDocSlug(rawSlug);
  const row = await findKnowledgeDocBySlug(env, tenantId, slug);
  if (!row) {
    throw new HttpError(404, "doc_not_found", `knowledge doc not found: ${slug}`);
  }
  await assertCanReadKnowledgeDoc(env, tenantId, row, options);

  const outgoing = await listOutgoingKnowledgeLinks(env, tenantId, row.id, 20, options);
  const incoming = await listIncomingKnowledgeLinks(env, tenantId, row.id, 12, options);
  const parentMoc = outgoing.find((link) => link.relation === "parent")?.doc ?? null;
  const children = outgoing
    .filter((link) => link.relation === "child")
    .map((link) => link.doc)
    .slice(0, KNOWLEDGE_CONTEXT_LIMITS.children);

  const excludeIds = new Set<string>([row.id, ...(parentMoc ? [parentMoc.id] : []), ...children.map((child) => child.id)]);
  const related = dedupeSummaryDocs(
    [
      ...outgoing.filter((link) => link.relation === "related").map((link) => link.doc),
      ...outgoing.filter((link) => link.relation === "references" || link.relation === "requires").map((link) => link.doc),
      ...incoming.filter((link) => link.relation === "related" || link.relation === "references").map((link) => link.doc)
    ],
    excludeIds
  ).slice(0, KNOWLEDGE_CONTEXT_LIMITS.related);

  const directLinks = outgoing
    .filter((link) => link.relation !== "parent" && link.relation !== "child")
    .slice(0, KNOWLEDGE_CONTEXT_LIMITS.direct_links);

  return {
    current: rowToSummary(row),
    parent_moc: parentMoc,
    related,
    children,
    direct_links: directLinks,
    limits: KNOWLEDGE_CONTEXT_LIMITS
  };
}

export async function listKnowledgeDocSlugs(env: Env, tenantId: string) {
  return listTenantKnowledgeDocLookups(env, tenantId);
}
