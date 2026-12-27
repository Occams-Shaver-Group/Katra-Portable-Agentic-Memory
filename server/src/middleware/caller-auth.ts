/**
 * REST caller-auth middleware (F1 — caller-bound identities)
 *
 * Resolves the REST caller with the same resolveCallerIdentity() used by the
 * MCP server, then runs the request within that caller identity so route
 * handlers can attribute writes via getCaller().
 *
 * Auth semantics (single-tenant, the default):
 * - loopback            → trusted katra (no key needed)
 * - admin key (KATRA)   → trusted katra
 * - client_keys-mapped  → untrusted identity
 * - legacy env key      → katra untrusted
 * - valid but unmapped  → 401 (rejected loudly)
 * - open-access mode    → no key configured at all: requests proceed ONLY with
 *                         an explicit KATRA_ALLOW_OPEN_ACCESS=true opt-in,
 *                         using the safe default caller
 *                         ({ DEFAULT_USER_ID, trusted: false }); otherwise 401
 */

import type { Context, Next } from 'hono';
import type { IncomingMessage } from 'node:http';

import {
  resolveCallerIdentity,
  validateKatraKey,
  isKatraAuthConfigured,
} from '../kernel/auth/api-key-manager.js';
import { getCaller, runWithCaller, type CallerIdentity } from '../kernel/auth/caller-identity.js';
import { isMultiTenant, runWithSystemDb, runWithTenant } from '../kernel/tenant/tenant-context.js';
import { resolveTenant } from '../kernel/tenant/tenant-service.js';

/**
 * Paths exempt from API-key auth (health check, static profile catalogue, and
 * the caller's own identity record).
 *
 * ITER-2: `/api/v1/admin/personality` left this list — the saved personality
 * is now resolved per caller, so the dashboard authenticates. The static
 * profile catalogue (`/api/v1/admin/personality/profiles`) stays public: it
 * carries no identity data.
 *
 * `/api/v1/admin/dashboard-stats` and the `/api/v1/admin/pubsub/*` reads also
 * left this list: they expose deployment-wide data (memory excerpts, user ids,
 * pending approvals, agent presence), so they require an authenticated caller.
 * `/api/v1/admin/memory-search` likewise requires an authenticated caller.
 * Exemptions apply in single-tenant mode only — multi-tenant requests must
 * always present a key so the tenant can be resolved before any handler runs.
 */
const AUTH_SKIP_PATHS = new Set([
  '/api/v1/health',
  '/api/v1/admin/personality/profiles',
  '/api/v1/admin/identity',
]);

/**
 * Deployment-wide admin reads: authenticate AND require a trusted caller
 * (loopback / admin key). An untrusted client-key identity must not read the
 * whole instance's dashboard or pubsub presence even if a downstream route
 * list is permissive.
 */
const TRUSTED_ADMIN_READ_PATHS = new Set([
  '/admin/dashboard-stats',
  '/api/v1/admin/dashboard-stats',
  '/admin/pubsub/presence',
  '/api/v1/admin/pubsub/presence',
  '/admin/pubsub/topics',
  '/api/v1/admin/pubsub/topics',
  '/admin/pubsub/muted',
  '/api/v1/admin/pubsub/muted',
  '/api/v1/ingestion-timeout',
  '/api/v1/test-ingestion',
]);

/**
 * Resolve the caller identity for a Hono request, reusing the raw Node
 * request when available (loopback socket detection); falls back to
 * Hono-normalized headers/url (e.g. in fetch()-style tests).
 */
export function resolveCallerFromHono(c: Context): Promise<CallerIdentity | null> {
  const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
  if (incoming) {
    return resolveCallerIdentity({
      socket: incoming.socket,
      headers: incoming.headers,
      url: incoming.url,
    });
  }
  return resolveCallerIdentity({
    remoteAddress: undefined,
    headers: {
      'x-mcp-auth': c.req.header('x-mcp-auth'),
      authorization: c.req.header('authorization'),
    },
    url: c.req.url,
  });
}

/** Run the rest of the request inside the resolved caller identity. */
function runWithCallerOrDefault<T>(caller: CallerIdentity | null, fn: () => T): T {
  return runWithCaller(caller ?? getCaller(), fn);
}

/**
 * Hono middleware for `/api/*`: resolve the caller, enforce auth, and run the
 * request within runWithCaller so downstream handlers see the caller.
 */
export function createCallerAuthMiddleware(): (c: Context, next: Next) => Promise<Response | void> {
  return async (c, next) => {
    const caller = await resolveCallerFromHono(c);
    const proceed = () => runWithCallerOrDefault(caller, () => next());

    // Multi-tenant mode: resolve API key to tenant BEFORE any auth exemption
    // is considered. An exempt path must never bypass tenant-key validation
    // or skip tenant resolution (which would route the request to the wrong
    // database / leave no tenant context).
    if (isMultiTenant()) {
      const auth = c.req.header('Authorization');
      const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
      if (!token) {
        return c.json({ error: 'Unauthorized', message: 'API key required' }, 401);
      }

      // Admin key gets full access (including tenant management), explicitly
      // scoped to the system database since there is no tenant context.
      if (validateKatraKey(token)) {
        return runWithSystemDb(() => proceed());
      }

      // Resolve tenant
      const tenant = await resolveTenant(token);
      if (!tenant) {
        return c.json({ error: 'Unauthorized', message: 'Invalid API key' }, 401);
      }

      // Set tenant context for downstream handlers
      return runWithTenant(
        { tenant_id: tenant.tenant_id, database_name: tenant.database_name, plan: tenant.plan },
        () => proceed(),
      );
    }

    // Single-tenant exemption for health checks / read-only dashboard data
    // (identity is still resolved and set for these paths).
    // Read methods only: a mutating request on an exempt path must still
    // present a key.  Without the method check the exemption is a write hole,
    // not just a read shortcut.
    const isReadMethod = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (isReadMethod && AUTH_SKIP_PATHS.has(c.req.path)) {
      return proceed();
    }

    // Single-tenant mode (default).
    // A resolved caller (loopback, admin key, mapped client key, legacy env
    // key) is sufficient, except for deployment-wide admin reads which also
    // require the caller to be trusted.
    const requiresTrustedCaller = TRUSTED_ADMIN_READ_PATHS.has(c.req.path);
    if (caller && (!requiresTrustedCaller || caller.trusted)) {
      return proceed();
    }

    // Open access only with an explicit local-dev opt-in. Fail closed when
    // no API key is configured and the operator has not opted in.
    if (!isKatraAuthConfigured()) {
      if (process.env.KATRA_ALLOW_OPEN_ACCESS === 'true') {
        console.warn(
          '[auth] OPEN ACCESS MODE: no API key configured and KATRA_ALLOW_OPEN_ACCESS=true — /api/* is unauthenticated',
        );
        return proceed();
      }
    }

    return c.json({ error: 'Unauthorized', message: 'Invalid or missing API key' }, 401);
  };
}
