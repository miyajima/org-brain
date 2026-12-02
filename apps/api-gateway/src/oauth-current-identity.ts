import { HttpError } from '@org-brain/shared';
import { resolveVerifiedAccessUser } from './auth';
import { assertPermission } from './rbac-service';
import type { OAuthProps } from './mcp-oauth-cloudflare';
import type { Env } from './types';

// Identity bindings originate only in verified Access consent, never in client
// arguments. Raw D1 reads remain primary; no unconstrained replica session here.
export async function currentOAuthIdentity(env: Env, props: Pick<OAuthProps, 'identity'|'tenantId'|'principal'|'projectId'|'scopes'>) {
  if (!props.identity?.issuer || !props.identity.subject) return null;
  try {
    const grant = await resolveVerifiedAccessUser(env, { iss: props.identity.issuer, sub: props.identity.subject,
      ...(props.identity.email ? { email: props.identity.email } : {}) }, 'access-jwt', { requireExistingIdentity: true });
    if (grant.principal !== props.principal || !grant.allowedTenants.includes(props.tenantId)) return null;
    // Device grants have a fixed project. Native grants have no target project:
    // their handlers must apply current RBAC to each operation's actual target.
    if (props.projectId) for (const scope of props.scopes) {
      await assertPermission(env, { tenantId: props.tenantId, projectId: props.projectId, principal: grant.principal,
        permission: scope === 'orgbrain:read' ? 'read' : 'write', fallbackRole: grant.defaultRole });
    }
    return { defaultRole: grant.defaultRole };
  } catch (error) {
    if (error instanceof HttpError && [401,403,409].includes(error.status)) return null;
    throw error; // Policy/storage failures must never authenticate or downgrade to legacy.
  }
}

export async function currentNativeOAuthIdentity(env: Env, props: OAuthProps, grant: { userId: string; grantId: string; clientId: string }) {
  if (props.projectId) return null;
  if (props.identity || props.securityV2 || env.ORGBRAIN_OAUTH_SECURITY_V2 === 'true') {
    return currentOAuthIdentity(env, props);
  }

  // Native Access-backed grants issued before V2 only contain the verified
  // tenant and principal. Require the identity binding to exist at the start
  // of the issuance second recorded by the SDK.
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  if (!teamDomain || !env.OAUTH_KV) return null;
  // unwrapToken exposes the access-token timestamp. Read the pinned SDK's
  // exact grant record to keep the cutoff stable across token refreshes.
  const storedGrant = await env.OAUTH_KV.get<{ clientId: string; createdAt: number }>(`grant:${grant.userId}:${grant.grantId}`, 'json');
  if (!storedGrant || storedGrant.clientId !== grant.clientId) return null;
  const grantCreatedAt = storedGrant.createdAt;
  const issuedAtMs = grantCreatedAt * 1000;
  if (!Number.isSafeInteger(grantCreatedAt) || !Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) return null;
  const { results } = await env.OPEN_BRAIN_DB.prepare(`
    SELECT i.issuer, i.subject, CASE WHEN p.email_verified = 1 THEN p.email END AS email
    FROM user_identities i JOIN user_profiles p
      ON p.tenant_id = i.tenant_id AND p.principal = i.principal
    WHERE i.tenant_id = ? AND i.principal = ? AND i.provider_type = 'oidc'
      AND i.issuer = ? AND p.status = 'active' AND i.created_at <= ?
    LIMIT 2
  `).bind(props.tenantId, props.principal, `https://${teamDomain}`, issuedAtMs).all<NonNullable<OAuthProps['identity']>>();
  return results.length === 1 ? currentOAuthIdentity(env, { ...props, identity: results[0] }) : null;
}
