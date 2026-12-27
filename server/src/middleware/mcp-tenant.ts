/**
 * MCP HTTP tenant context (F2.2) — tenant resolution parity with REST.
 *
 * REST `/api/*` resolves the tenant from the presented API key in
 * `createCallerAuthMiddleware` and runs the request inside `runWithTenant`.
 * MCP HTTP requests must resolve the tenant the same way in multi-tenant
 * mode: admin key → full access without tenant context; tenant key →
 * `runWithTenant({ tenant_id, database_name, plan }, ...)`; missing or
 * unresolved key → rejected. Single-tenant mode is unchanged.
 */

import { isMultiTenant, runWithSystemDb, runWithTenant } from '../kernel/tenant/tenant-context.js';
import { resolveTenant } from '../kernel/tenant/tenant-service.js';
import { validateKatraKey, extractPresentedKey } from '../kernel/auth/api-key-manager.js';

export interface McpTenantContext {
  tenant_id: string;
  database_name: string;
  plan: string;
}

export type McpTenantResolution =
  | { ok: true; tenant: McpTenantContext | null }
  | { ok: false; reason: string };

export async function resolveMcpTenant(req: {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}): Promise<McpTenantResolution> {
  if (!isMultiTenant()) {
    return { ok: true, tenant: null };
  }

  const token = extractPresentedKey(req.headers, req.url);
  if (!token) {
    return { ok: false, reason: 'API key required' };
  }

  // Admin key gets full access without tenant context (matches REST).
  if (validateKatraKey(token)) {
    return { ok: true, tenant: null };
  }

  const tenant = await resolveTenant(token);
  if (!tenant) {
    return { ok: false, reason: 'Invalid API key' };
  }

  return {
    ok: true,
    tenant: {
      tenant_id: tenant.tenant_id,
      database_name: tenant.database_name,
      plan: tenant.plan,
    },
  };
}

export async function withMcpTenant<T>(
  req: {
    headers: Record<string, string | string[] | undefined>;
    url?: string;
  },
  fn: () => Promise<T>,
): Promise<{ ok: true; result: T } | { ok: false; reason: string }> {
  const resolution = await resolveMcpTenant(req);
  if (!resolution.ok) {
    return resolution;
  }
  if (resolution.tenant === null) {
    // Admin key path in multi-tenant mode: explicitly system-scoped, matching
    // REST. Single-tenant mode needs no system scope.
    const result = isMultiTenant() ? await runWithSystemDb(fn) : await fn();
    return { ok: true, result };
  }
  return { ok: true, result: await runWithTenant(resolution.tenant, fn) };
}
