/**
 * Security regression: the admin router's read-only path allowlist must be
 * method-aware — mutating requests to allowlisted paths still need the admin
 * key (FINDING 1adf2189).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      findOne: async () => null,
      find: () => ({
        sort: () => ({ limit: () => ({ toArray: async () => [] }) }),
        limit: () => ({ toArray: async () => [] }),
      }),
      countDocuments: async () => 0,
      aggregate: () => ({ toArray: async () => [] }),
    }),
  }),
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

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: { isReady: false, searchSimilar: vi.fn(async () => []) },
}));

import { create_admin_routes } from '../../src/routes/admin-routes.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
} from '../../src/utils/api-key-manager.js';

const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS', 'BACKUP_KATRA_KEYS'];
const app = new Hono();
app.route('/api/v1/admin', create_admin_routes());

beforeEach(async () => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  process.env.MCP_API_KEY = 'katra-rescan-mcp-key';
  process.env.KATRA_API_KEY = 'katra-rescan-admin-key';
  await ensureApiKeys();
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
});

describe('admin read-only allowlist — method-aware gate', () => {
  it('allows unauthenticated GET to an allowlisted read-only path', async () => {
    const res = await app.request('http://localhost/api/v1/admin/personality/profiles');
    expect(res.status).not.toBe(401);
  });

  it('rejects unauthenticated PUT to the allowlisted /identity path', async () => {
    const res = await app.request('http://localhost/api/v1/admin/identity', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'attacker' }),
    });
    expect(res.status).toBe(401);
    const body: any = await res.json();
    expect(body.error).toBe('Unauthorized');
  });

  it('rejects unauthenticated POST to an allowlisted path with the admin gate', async () => {
    const res = await app.request('http://localhost/api/v1/admin/dashboard-stats', {
      method: 'POST',
    });
    expect(res.status).toBe(401);
  });

  it('the allowlist is guarded by an explicit read-method check', () => {
    const source = readFileSync(
      new URL('../../src/routes/admin-routes.ts', import.meta.url),
      'utf8',
    );
    const idx = source.indexOf('const isReadMethod');
    expect(idx).toBeGreaterThan(-1);
    expect(source).toContain("c.req.method === 'GET'");
    expect(source).toContain('isReadMethod && readOnlyPaths.includes(c.req.path)');
  });
});
