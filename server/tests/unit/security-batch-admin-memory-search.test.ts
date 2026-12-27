/**
 * Security tests: admin memory-search auth, caller scoping, collection
 * allowlist, and admin error-leak hardening.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

const h = vi.hoisted(() => {
  const accessed: string[] = [];
  const FIXTURES: Record<string, any[]> = {
    episodic_events: [
      { _id: 'e-a', user_id: 'agent-a', timestamp: new Date('2026-09-10T10:00:00Z'), content: { message: 'alpha marker' } },
      { _id: 'e-b', user_id: 'agent-b', timestamp: new Date('2026-09-09T10:00:00Z'), content: { message: 'beta marker' } },
    ],
    semantic_facts: [
      { _id: 's-a', user_id: 'agent-a', created_at: new Date('2026-09-09T12:00:00Z'), content: 'alpha marker' },
      { _id: 's-b', user_id: 'agent-b', created_at: new Date('2026-09-08T12:00:00Z'), content: 'beta marker' },
    ],
    knowledge_nodes: [
      { _id: 'k-a', user_id: 'agent-a', updated_at: new Date('2026-09-09T09:00:00Z'), name: 'alpha marker' },
      { _id: 'k-b', user_id: 'agent-b', updated_at: new Date('2026-09-08T09:00:00Z'), name: 'beta marker' },
    ],
    reflective_journals: [
      { _id: 'r-a', user_id: 'agent-a', created_at: new Date('2026-09-09T08:00:00Z'), narrative: 'alpha marker' },
      { _id: 'r-b', user_id: 'agent-b', created_at: new Date('2026-09-08T08:00:00Z'), narrative: 'beta marker' },
    ],
  };

  const regexMatch = (value: any, cond: any): boolean => {
    if (value == null || typeof value !== 'string') return false;
    const re = cond && cond.$regex;
    if (!re) return false;
    try {
      return new RegExp(re, cond.$options || '').test(value);
    } catch {
      return false;
    }
  };

  const matchesFilter = (doc: any, filter: any): boolean => {
    if (!filter || Object.keys(filter).length === 0) return true;
    if (filter.$and && !filter.$and.every((f: any) => matchesFilter(doc, f))) return false;
    if (filter.$or && !filter.$or.some((f: any) => matchesFilter(doc, f))) return false;
    if (filter.$text) {
      const search = String(filter.$text.$search || '').toLowerCase();
      const hay = [
        doc.content && typeof doc.content === 'object' ? doc.content.message : doc.content,
        doc.name,
        doc.narrative,
        doc.fact,
      ].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(search)) return false;
    }
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$text' || k === '$and' || k === '$or') continue;
      const parts = k.split('.');
      let val: any = doc;
      for (const p of parts) val = val == null ? undefined : val[p];
      if (k === 'user_id') {
        if (doc.user_id !== v) return false;
      } else if (v && typeof v === 'object' && '$regex' in (v as any)) {
        if (!regexMatch(val, v)) return false;
      } else if (val !== v) {
        return false;
      }
    }
    return true;
  };

  const chain = (items: any[]) => ({
    sort: () => chain(items),
    limit: () => chain(items),
    toArray: async () => items,
  });

  return { accessed, FIXTURES, matchesFilter, chain };
});

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => {
      h.accessed.push(name);
      if (name === 'system_settings') {
        return { findOne: async () => null };
      }
      return {
        find: (filter: any) => {
          const docs = (h.FIXTURES[name] || []).filter((d: any) => h.matchesFilter(d, filter));
          return h.chain(docs);
        },
      };
    },
  }),
  is_database_connected: () => true,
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

import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_admin_routes } from '../../src/routes/admin-routes.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const ADMIN_KEY = 'katra-admin-memory-search-security-key';
const AGENT_A_KEY = 'katra-agent-a-memory-search-security-key';
const AGENT_B_KEY = 'katra-agent-b-memory-search-security-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS', 'BACKUP_KATRA_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/admin', create_admin_routes());

function search(params: Record<string, string>, key?: string) {
  const qs = new URLSearchParams(params).toString();
  const headers: Record<string, string> = {};
  if (key) headers['Authorization'] = `Bearer ${key}`;
  return app.request(`http://localhost/api/v1/admin/memory-search?${qs}`, { headers });
}

beforeEach(async () => {
  h.accessed.length = 0;
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  process.env.MCP_API_KEY = 'katra-mcp-memory-search-security-key';
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys();
  registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
  registerClientKeyIdentity(hashApiKey(AGENT_B_KEY), 'agent-b');
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
});

describe('GET /api/v1/admin/memory-search — authentication', () => {
  it('rejects unauthenticated callers with 401 when auth is configured', async () => {
    const res = await search({ query: 'marker' });
    expect(res.status).toBe(401);
  });

  it('source allowlists no longer exempt memory-search', () => {
    const callerAuth = readFileSync(new URL('../../src/middleware/caller-auth.ts', import.meta.url), 'utf8');
    const adminRoutes = readFileSync(new URL('../../src/routes/admin-routes.ts', import.meta.url), 'utf8');
    const docs = readFileSync(new URL('../../../docs/API-REFERENCE.md', import.meta.url), 'utf8');

    const skipStart = callerAuth.indexOf('const AUTH_SKIP_PATHS');
    const skipEnd = callerAuth.indexOf(']);', skipStart);
    expect(callerAuth.slice(skipStart, skipEnd)).not.toContain('memory-search');

    const roStart = adminRoutes.indexOf('const readOnlyPaths = [');
    const roEnd = adminRoutes.indexOf('];', roStart);
    expect(adminRoutes.slice(roStart, roEnd)).not.toContain('memory-search');

    const noAuthStart = docs.indexOf('**No-auth endpoints**');
    const noAuthEnd = docs.indexOf('**Caller-scoped**', noAuthStart);
    expect(noAuthStart).toBeGreaterThan(-1);
    expect(docs.slice(noAuthStart, noAuthEnd)).not.toContain('/api/v1/admin/memory-search');
    expect(docs).toContain('Authenticated, caller-scoped search across memory collections');
  });
});

describe('GET /api/v1/admin/memory-search — caller scoping', () => {
  it('an untrusted caller key only sees its own memories even when naming another user_id', async () => {
    const own = await search({ query: 'marker' }, AGENT_A_KEY);
    expect(own.status).toBe(200);
    const ownBody = await own.json();
    expect(ownBody.results.length).toBeGreaterThan(0);
    expect(ownBody.results.every((r: any) => r.user_id === 'agent-a')).toBe(true);

    const spoofed = await search({ query: 'marker', user_id: 'agent-b' }, AGENT_A_KEY);
    expect(spoofed.status).toBe(200);
    const spoofedBody = await spoofed.json();
    expect(spoofedBody.results.length).toBeGreaterThan(0);
    expect(spoofedBody.results.every((r: any) => r.user_id === 'agent-a')).toBe(true);
    expect(JSON.stringify(spoofedBody)).not.toContain('beta marker');
  });

  it('the admin key may search cross-user and all users', async () => {
    const userB = await search({ query: 'marker', user_id: 'agent-b' }, ADMIN_KEY);
    expect(userB.status).toBe(200);
    const userBBody = await userB.json();
    expect(userBBody.results.length).toBeGreaterThan(0);
    expect(userBBody.results.every((r: any) => r.user_id === 'agent-b')).toBe(true);

    const all = await search({ query: 'marker' }, ADMIN_KEY);
    expect(all.status).toBe(200);
    const allBody = await all.json();
    const users = new Set(allBody.results.map((r: any) => r.user_id));
    expect(users.has('agent-a')).toBe(true);
    expect(users.has('agent-b')).toBe(true);
  });
});

describe('GET /api/v1/admin/memory-search — collection allowlist', () => {
  it('rejects unknown collection names with 400 and never reads them', async () => {
    const res = await search({ query: 'marker', collection: 'users' }, ADMIN_KEY);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ success: false, error: 'Invalid collection' });
    expect(h.accessed).not.toContain('users');
  });

  it('rejects prototype-chain lookup keys with 400', async () => {
    for (const collection of ['__proto__', 'constructor', 'toString']) {
      const res = await search({ query: 'marker', collection }, ADMIN_KEY);
      expect(res.status).toBe(400);
    }
  });

  it('accepts the documented aliases/canonical names', async () => {
    for (const collection of ['episodic', 'episodic_events', 'semantic', 'knowledge', 'reflections']) {
      const res = await search({ query: 'marker', collection }, ADMIN_KEY);
      expect(res.status).toBe(200);
    }
  });
});

describe('admin error responses — no internal stack/error leakage', () => {
  it('test-extraction body parse failure returns a generic 500 without stack', async () => {
    const res = await app.request('http://localhost/api/v1/admin/test-extraction', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ADMIN_KEY}`,
      },
      body: '{not json',
    });
    expect(res.status).toBe(500);
    const body: any = await res.json();
    expect(body).toEqual({ success: false, error: 'Internal server error' });
    expect(body.stack).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('JSON');
  });

  it('admin routes/service do not return stack fields', () => {
    const adminRoutes = readFileSync(new URL('../../src/routes/admin-routes.ts', import.meta.url), 'utf8');
    const adminService = readFileSync(
      new URL('../../src/services/orchestration/admin-service.ts', import.meta.url),
      'utf8',
    );
    expect(adminRoutes).not.toContain('stack:');
    expect(adminService).not.toContain('stack:');
    expect(adminService).not.toContain('get_error_stack');
  });
});
