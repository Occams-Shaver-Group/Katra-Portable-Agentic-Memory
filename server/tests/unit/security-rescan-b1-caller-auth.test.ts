/**
 * Security rescan regression tests: auth exemptions no longer expose
 * deployment-wide admin dashboard / pubsub reads.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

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

import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const ADMIN_KEY = 'katra-admin-rescan-caller-auth-key';
const CLIENT_KEY = 'katra-client-rescan-caller-auth-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS', 'BACKUP_KATRA_KEYS', 'MULTI_TENANT'];

const SENSITIVE_PATHS = [
  '/api/v1/admin/dashboard-stats',
  '/api/v1/admin/pubsub/presence',
  '/api/v1/admin/pubsub/topics',
  '/api/v1/admin/pubsub/muted',
];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
for (const path of SENSITIVE_PATHS) {
  app.get(path, (c) => c.json({ ok: true }));
}
app.get('/api/v1/health', (c) => c.json({ ok: true }));
app.get('/api/v1/admin/personality/profiles', (c) => c.json({ ok: true }));

beforeEach(async () => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  process.env.MCP_API_KEY = 'katra-mcp-rescan-caller-auth-key';
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys();
  registerClientKeyIdentity(hashApiKey(CLIENT_KEY), 'agent-a');
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
});

describe('caller-auth — sensitive admin reads require authentication', () => {
  it('exempt list no longer contains dashboard-stats or pubsub reads', () => {
    const source = readFileSync(new URL('../../src/middleware/caller-auth.ts', import.meta.url), 'utf8');
    const start = source.indexOf('const AUTH_SKIP_PATHS');
    const end = source.indexOf(']);', start);
    const skipBlock = source.slice(start, end);
    for (const path of [
      '/api/v1/admin/dashboard-stats',
      '/api/v1/admin/pubsub/presence',
      '/api/v1/admin/pubsub/topics',
      '/api/v1/admin/pubsub/muted',
    ]) {
      expect(skipBlock).not.toContain(path);
    }
  });

  it('rejects unauthenticated requests with 401', async () => {
    for (const path of SENSITIVE_PATHS) {
      const res = await app.request(`http://localhost${path}`);
      expect(res.status, path).toBe(401);
    }
  });

  it('rejects an untrusted client key for deployment-wide admin reads', async () => {
    for (const path of SENSITIVE_PATHS) {
      const res = await app.request(`http://localhost${path}`, {
        headers: { Authorization: `Bearer ${CLIENT_KEY}` },
      });
      expect(res.status, path).toBe(401);
    }
  });

  it('allows the admin key', async () => {
    for (const path of SENSITIVE_PATHS) {
      const res = await app.request(`http://localhost${path}`, {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      });
      expect(res.status, path).toBe(200);
    }
  });

  it('keeps health and the static profile catalogue public', async () => {
    expect((await app.request('http://localhost/api/v1/health')).status).toBe(200);
    expect((await app.request('http://localhost/api/v1/admin/personality/profiles')).status).toBe(200);
  });
});
