/**
 * Security tests: caller-auth exemption ordering in multi-tenant mode,
 * header-only key carriers, graph-routes fail-closed auth, and the privileged
 * memory data-repair endpoint.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

vi.hoisted(() => {
  delete process.env.KATRA_ENABLE_DEBUG_ENDPOINTS;
});

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => null,
  is_database_connected: () => false,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({}),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

vi.mock('../../src/kernel/tenant/tenant-service.js', () => ({
  resolveTenant: async (apiKey: string) => {
    if (apiKey === 'tenant-a-key') {
      return { tenant_id: 'tnt_a', database_name: 'katra_tnt_a', plan: 'pro' };
    }
    return null;
  },
}));

import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_knowledge_graph_routes } from '../../src/routes/graph-routes.js';
import { create_memory_routes } from '../../src/routes/memory-routes.js';
import { getTenantContext } from '../../src/kernel/tenant/tenant-context.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const ADMIN_KEY = 'katra-admin-caller-auth-security-key';
const AGENT_A_KEY = 'katra-agent-a-caller-auth-security-key';
const TENANT_KEY = 'tenant-a-key';
const envNames = [
  'MCP_API_KEY',
  'ADMIN_API_KEY',
  'KATRA_API_KEY',
  'BACKUP_MCP_KEYS',
  'BACKUP_KATRA_KEYS',
  'MULTI_TENANT',
];

beforeEach(async () => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  process.env.MCP_API_KEY = 'katra-mcp-caller-auth-security-key';
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys();
  registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
});

describe('multi-tenant caller auth — exempt paths cannot bypass tenant auth', () => {
  function tenantApp() {
    const app = new Hono();
    app.use('/api/*', createCallerAuthMiddleware());
    app.get('/api/v1/admin/dashboard-stats', (c) =>
      c.json({ ok: true, tenant: getTenantContext()?.tenant_id ?? null }),
    );
    app.get('/api/v1/health', (c) => c.json({ status: 'ok' }));
    return app;
  }

  it('unauthenticated requests to AUTH_SKIP_PATHS are rejected when MULTI_TENANT=true', async () => {
    process.env.MULTI_TENANT = 'true';
    const app = tenantApp();
    for (const path of ['/api/v1/admin/dashboard-stats', '/api/v1/health']) {
      const res = await app.request(`http://localhost${path}`);
      expect(res.status, path).toBe(401);
    }
  });

  it('the admin key and valid tenant keys still pass and tenant context is set', async () => {
    process.env.MULTI_TENANT = 'true';
    const app = tenantApp();

    const admin = await app.request('http://localhost/api/v1/admin/dashboard-stats', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(admin.status).toBe(200);
    expect((await admin.json()).tenant).toBeNull();

    const tenant = await app.request('http://localhost/api/v1/admin/dashboard-stats', {
      headers: { Authorization: `Bearer ${TENANT_KEY}` },
    });
    expect(tenant.status).toBe(200);
    expect((await tenant.json()).tenant).toBe('tnt_a');

    const invalid = await app.request('http://localhost/api/v1/admin/dashboard-stats', {
      headers: { Authorization: 'Bearer not-a-key' },
    });
    expect(invalid.status).toBe(401);
  });

  it('single-tenant exempt paths still work without a key', async () => {
    const app = tenantApp();
    const res = await app.request('http://localhost/api/v1/health');
    expect(res.status).toBe(200);
  });
});

describe('shared Katra auth middleware — no query-string keys', () => {
  it('katra-auth reads headers only (no query token path)', () => {
    const source = readFileSync(new URL('../../src/middleware/katra-auth.ts', import.meta.url), 'utf8');
    expect(source).not.toContain("query('token')");
    expect(source).not.toContain('allowQueryToken');
    expect(source).toContain("c.req.header('x-mcp-auth')");
    expect(source).toContain('validateKatraKey(tokenToValidate)');
  });
});

describe('graph-routes — auth guard fails closed', () => {
  it('rejects unauthenticated requests even when KATRA_API_KEY is unset', async () => {
    for (const name of envNames) delete process.env[name];
    clearClientKeyIdentities();
    // validateKatraKey has no configured validators and no env key
    const app = new Hono();
    app.route('/api/v1/memory/enhance', create_knowledge_graph_routes());

    const res = await app.request('http://localhost/api/v1/memory/enhance/stats');
    expect(res.status).toBe(401);
  });

  it('uses the shared middleware and has no env-unset fail-open branch', () => {
    const source = readFileSync(new URL('../../src/routes/graph-routes.ts', import.meta.url), 'utf8');
    expect(source).toContain('createKatraAuthMiddleware()');
    expect(source).not.toContain('process.env.KATRA_API_KEY');
  });
});

describe('POST /api/v1/memory/repair/user-ids — privileged endpoint', () => {
  const app = new Hono();
  app.use('/api/*', createCallerAuthMiddleware());
  app.route('/api/v1/memory', create_memory_routes());

  function repair(key: string, body: unknown = { target_user_id: 'agent-a' }) {
    return app.request('http://localhost/api/v1/memory/repair/user-ids', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
    });
  }

  it('rejects an untrusted client key with 403', async () => {
    const res = await repair(AGENT_A_KEY);
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('Forbidden');
    expect(body.error).toContain('admin or trusted caller required');
  });

  it('allows the admin key past the auth gate (then hits the debug-endpoint gate)', async () => {
    const res = await repair(ADMIN_KEY);
    expect(res.status).toBe(403);
    const body: any = await res.json();
    expect(body.error).toContain('Debug endpoints are disabled');
  });
});
