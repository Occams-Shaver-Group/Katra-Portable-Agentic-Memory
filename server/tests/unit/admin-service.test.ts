/**
 * Unit tests: F2.7 — admin route/service extraction.
 *
 * `routes/admin-routes.ts` is a thin Hono adapter; handler logic, query
 * helpers and memory-search helpers live in
 * `services/orchestration/admin-service.ts` and return `{ status, body }`.
 * These tests lock in:
 *   - the route source really is thin (no DB/Redis/client access, allowed
 *     imports only, auth allowlist + route registration kept);
 *   - service functions return `{ status, body }` with the original shapes
 *     (dashboard stats, episodic event stats, index stats, memory search);
 *   - the auth-relevant paths: caller-pinned personality (self vs another
 *     identity) and the admin-key gate on identity lookups.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => {
  const holder: { db: any; indexFailure: Error | null } = { db: null, indexFailure: null };

  const episodicManager = {
    getEventStats: vi.fn(async () => ({ total_events: 12 })),
    getDuplicationStats: vi.fn(async () => ({ duplicate_groups: 0 })),
    identifyAndCleanupDuplicates: vi.fn(async () => ({ removed: 0 })),
  };

  class IndexManager {
    constructor(private readonly db: any) {}
    async getIndexStats() {
      if (holder.indexFailure) throw holder.indexFailure;
      return { indexes: 3 };
    }
    async cleanupAndRecreateIndexes() {
      if (holder.indexFailure) throw holder.indexFailure;
      return { rebuilt: true };
    }
  }

  return { holder, episodicManager, IndexManager };
});

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.holder.db,
  is_database_connected: () => h.holder.db !== null,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  getMemoryScope: async () => ({ mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] }),
  buildScopeFilter: async (user_id?: string) => ({ user_id: user_id ?? 'katra' }),
  invalidateScopeCache: () => {},
  DEFAULT_USER_ID: 'katra',
}));

vi.mock('../../src/services/memory/episodic-event-manager.js', () => ({
  getEpisodicEventManager: () => h.episodicManager,
}));

vi.mock('../../src/database/index-management.js', () => ({
  IndexManager: h.IndexManager,
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    getServiceStatus: () => ({ ready: true }),
    testService: async () => ({ success: true }),
    apply_config: () => true,
    cacheStats: { lastReset: null, totalCalls: 0, cacheHits: 0, cacheMisses: 0, cachedTokens: 0, totalTokens: 0 },
    resetCacheStats: () => {},
  },
  get_llm_config_from_db: async () => null,
  save_llm_config_to_db: async () => {},
}));

vi.mock('../../src/services/processing/background-processor.js', () => ({
  backgroundProcessor: {
    forceProcessAll: async () => ({ processed: 2, failed: 1 }),
    start: () => {},
    stop: () => {},
    getProcessingStats: async () => ({ running: false }),
  },
}));

vi.mock('../../src/services/processing/sleep-consolidation-service.js', () => ({
  SleepConsolidationService: {
    get_instance: () => ({ consolidate: async () => ({ success: true }) }),
  },
}));

vi.mock('../../src/services/memory/entity-resolver.js', () => ({
  entityResolver: { batchResolveEntities: async () => ({ resolved: 0 }) },
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: { isReady: false, searchSimilar: async () => [] },
}));

import { Hono } from 'hono';
import { FakeDb } from '../helpers/fake-mongo.js';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_admin_routes } from '../../src/routes/admin-routes.js';
import {
  getDashboardStats,
  getEventStats,
  getIdentity,
  getIndexStats,
  getMemorySearch,
  getPersonality,
  putIdentity,
  putPersonality,
  rebuildIndexes,
} from '../../src/services/orchestration/admin-service.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const ADMIN_KEY = 'katra-admin-f27-service-key';
const AGENT_A_KEY = 'katra-agent-a-f27-service-key';
const AGENT_B_KEY = 'katra-agent-b-f27-service-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS', 'BACKUP_KATRA_KEYS', 'PER_IDENTITY_PERSONALITY'];

const FAKE_DB = new FakeDb();
const settings = () => FAKE_DB.collection('system_settings');

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/admin', create_admin_routes());

async function call(
  method: 'GET' | 'PUT',
  path: string,
  opts: { key?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {};
  if (opts.key) headers['Authorization'] = `Bearer ${opts.key}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await app.request(`http://localhost/api/v1/admin${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  vi.clearAllMocks();
  h.holder.db = null;
  h.holder.indexFailure = null;
  FAKE_DB.reset();
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  delete process.env.PER_IDENTITY_PERSONALITY;
  process.env.MCP_API_KEY = 'katra-mcp-f27-service-key';
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys();
  registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
  registerClientKeyIdentity(hashApiKey(AGENT_B_KEY), 'agent-b');
});

afterEach(() => {
  FAKE_DB.reset();
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
});

// ---------------------------------------------------------------------------
// Source assertions — the route is a thin adapter; the service owns the logic
// ---------------------------------------------------------------------------
describe('admin-routes.ts is a thin Hono adapter', () => {
  const routeSource = readFileSync(new URL('../../src/routes/admin-routes.ts', import.meta.url), 'utf8');
  const serviceSource = readFileSync(
    new URL('../../src/services/orchestration/admin-service.ts', import.meta.url),
    'utf8',
  );

  it('has no direct DB/Redis/collection access', () => {
    expect(routeSource).not.toContain('get_database');
    expect(routeSource).not.toContain('get_redis_client');
    expect(routeSource).not.toContain('.collection(');
  });

  it('keeps the admin auth allowlist block and the route factory', () => {
    expect(routeSource).toContain('const readOnlyPaths = [');
    const start = routeSource.indexOf('const readOnlyPaths = [');
    const end = routeSource.indexOf('];', start);
    const readOnlyPaths = routeSource.slice(start, end);
    expect(readOnlyPaths).toContain("'/api/v1/admin/personality/profiles'");
    expect(readOnlyPaths).not.toContain("'/admin/personality',");
    expect(readOnlyPaths).not.toContain("'/api/v1/admin/personality',");
    expect(routeSource).toContain('export const create_admin_routes');
    expect(routeSource).toContain('PERSONALITY_PATHS');
    expect(routeSource).toContain('hasAdminKey');
  });

  it('imports only hono, allowed utils, rate-limit and the admin service', () => {
    const specifiers = [...routeSource.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specifiers).toContain('../services/orchestration/admin-service.js');
    for (const spec of specifiers) {
      expect(
        spec === 'hono'
          || spec === '../middleware/rate-limit.js'
          || spec === '../services/orchestration/admin-service.js'
          || spec.startsWith('../utils/'),
        `unexpected route import: ${spec}`,
      ).toBe(true);
    }
    expect(specifiers.some((s) => s.startsWith('../database/'))).toBe(false);
    expect(specifiers.some((s) => s.startsWith('../services/') && !s.startsWith('../services/orchestration/admin-service'))).toBe(false);
  });

  it('admin-service owns DB access and never imports routes or caller-identity util', () => {
    expect(serviceSource).toContain("from '../../database/connection.js'");
    expect(serviceSource).toContain("from '../../database/redis-connection.js'");
    expect(serviceSource).toContain('.collection(');
    expect(serviceSource).not.toMatch(/from\s+'[^']*routes\//);
    expect(serviceSource).not.toContain('utils/caller-identity');
    for (const fn of [
      'clearAll',
      'getDashboardStats',
      'getMemorySearch',
      'getDatabaseStats',
      'testLlm',
      'getDebugCollections',
      'forceProcessBackground',
      'updateTaskStatus',
      'getBackgroundStatus',
      'testExtraction',
      'getDuplicationStats',
      'analyzeDuplicates',
      'cleanupDuplicates',
      'getEpisodicStats',
      'enableBackgroundProcessor',
      'disableBackgroundProcessor',
      'processUnprocessedEvents',
      'getBackgroundProcessorStatus',
      'resolveEntities',
      'getEventStats',
      'rebuildIndexes',
      'getIndexStats',
      'cleanupUnhelpfulResponses',
      'testConversation',
      'triggerReflection',
      'getSystemIdentity',
      'getMemoryScopeConfig',
      'putMemoryScope',
      'getLlmConfig',
      'putLlmConfig',
      'testLlmConfig',
      'getCacheStats',
      'deleteCacheStats',
      'getPubsubPresence',
      'getPubsubTopics',
      'mutePubsub',
      'getMutedPubsub',
      'getPersonalityProfiles',
      'getPersonality',
      'putPersonality',
      'getIdentity',
      'putIdentity',
    ]) {
      expect(serviceSource, `missing service export ${fn}`).toMatch(new RegExp(`export async function ${fn}\\b`));
    }
  });
});

// ---------------------------------------------------------------------------
// Behaviour — service functions return { status, body } in the route shape
// ---------------------------------------------------------------------------
describe('admin-service: read handlers return { status, body }', () => {
  function chain(items: any[]) {
    return {
      sort: () => chain(items),
      limit: () => chain(items),
      toArray: async () => items,
    };
  }

  function dashboardDb() {
    const counts: Record<string, number> = {
      episodic_events: 5, semantic_facts: 4, knowledge_nodes: 3, reflective_journals: 2,
      reflection_nodes: 1, reflection_edges: 6, philosophical_insights: 7, agent_journal_auto: 8,
    };
    return {
      collection: (name: string) => ({
        countDocuments: async () => counts[name] ?? 0,
        find: (filter: any) => {
          if (filter && filter['metadata.status'] === 'pending_approval') {
            return chain([{
              id: 'p1',
              timestamp: new Date('2026-10-01T00:00:00Z'),
              event_type: 'heartbeat_action',
              content: { message: 'Entity: Acme Corp\nOutput: Investigate billing' },
              metadata: { status: 'pending_approval', assigned_agent: 'agent-a', confidence: 0.8 },
            }]);
          }
          return chain([{
            id: 'r1',
            timestamp: new Date('2026-10-02T00:00:00Z'),
            event_type: 'heartbeat_action',
            user_id: 'agent-a',
            content: { message: 'Entity: Acme\nOutput: done' },
            metadata: { status: 'done' },
          }]);
        },
        aggregate: () => ({
          toArray: async () => [{ _id: 'agent-a', count: 5, last_active: new Date('2026-10-02T00:00:00Z') }],
        }),
      }),
    };
  }

  it('getDashboardStats returns counts, mapped activity and pending approvals', async () => {
    h.holder.db = dashboardDb();
    const result = await getDashboardStats();

    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.counts).toEqual({
      episodic_events: 5,
      semantic_facts: 4,
      knowledge_nodes: 3,
      reflective_journals: 2,
      reflection_nodes: 1,
      reflection_edges: 6,
      philosophical_insights: 7,
      auto_journals: 8,
    });
    expect(result.body.recent_activity).toHaveLength(1);
    expect(result.body.recent_activity[0]).toMatchObject({
      id: 'r1',
      event_type: 'heartbeat_action',
      user_id: 'agent-a',
      status: 'done',
      entity: 'Acme',
    });
    expect(result.body.pending_approvals).toHaveLength(1);
    expect(result.body.pending_approvals[0]).toMatchObject({
      id: 'p1',
      entity: 'Acme Corp',
      assigned_agent: 'agent-a',
      status: 'pending_approval',
      action: 'Investigate billing',
    });
    expect(result.body.agents).toEqual([
      { user_id: 'agent-a', events: 5, last_active: expect.anything() },
    ]);
    expect(result.body.memory_scope).toEqual({ mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] });
  });

  it('getDashboardStats returns a 500 envelope when the database fails', async () => {
    h.holder.db = {
      collection: () => {
        throw new Error('mongo offline');
      },
    };
    const result = await getDashboardStats();
    expect(result.status).toBe(500);
    expect(result.body).toEqual({ success: false, error: 'Internal server error' });
  });

  it('getEventStats returns the episodic manager stats and 500 on failure', async () => {
    const ok = await getEventStats();
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(ok.body.stats).toEqual({ total_events: 12 });

    h.episodicManager.getEventStats.mockRejectedValueOnce(new Error('events unavailable'));
    const failed = await getEventStats();
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ success: false, error: 'events unavailable' });
  });

  it('getIndexStats and rebuildIndexes return { status, body } from IndexManager', async () => {
    h.holder.db = {};
    const stats = await getIndexStats();
    expect(stats.status).toBe(200);
    expect(stats.body).toEqual({ success: true, stats: { indexes: 3 } });

    const rebuilt = await rebuildIndexes();
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body).toEqual({ success: true, message: 'Index rebuild completed', result: { rebuilt: true } });

    h.holder.indexFailure = new Error('index lock');
    const failed = await getIndexStats();
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ success: false, error: 'index lock' });
  });

  it('getMemorySearch filters via the collection query and maps hits with id/_id/score', async () => {
    const docs = [
      {
        _id: 'e1',
        user_id: 'agent-a',
        timestamp: new Date('2026-10-01T00:00:00Z'),
        content: { message: 'known-item payload for the admin search' },
      },
    ];
    const matches = (doc: any, filter: any): boolean => {
      if (!filter || Object.keys(filter).length === 0) return true;
      if (filter.$text) {
        return JSON.stringify(doc).toLowerCase().includes(String(filter.$text.$search).toLowerCase());
      }
      if (filter.user_id && doc.user_id !== filter.user_id) return false;
      const clauses = filter.$or ?? [filter];
      return clauses.some((clause: any) => {
        const key = Object.keys(clause)[0];
        const cond = clause[key];
        if (cond && typeof cond === 'object' && '$regex' in cond) {
          const value = key.split('.').reduce((acc: any, part: string) => (acc == null ? undefined : acc[part]), doc);
          return typeof value === 'string' && new RegExp(cond.$regex, cond.$options || '').test(value);
        }
        if (key === 'user_id') return doc.user_id === cond;
        return true;
      });
    };
    h.holder.db = {
      collection: (name: string) => ({
        find: (filter: any) => {
          const items = name === 'episodic_events' ? docs.filter((d) => matches(d, filter)) : [];
          return chain(items);
        },
      }),
    };

    const admin = { caller: { user_id: 'katra', trusted: true, resolved: true }, isAdmin: true };
    const found = await getMemorySearch(
      { query: 'known-item payload', collection: 'episodic', limit: '10' },
      admin,
    );
    expect(found.status).toBe(200);
    expect(found.body.success).toBe(true);
    expect(found.body.results).toHaveLength(1);
    expect(found.body.results[0]).toMatchObject({
      id: 'e1',
      _id: 'e1',
      collection: 'episodic',
      content: 'known-item payload for the admin search',
    });
    expect('score' in found.body.results[0]).toBe(true);

    const missing = await getMemorySearch(
      { query: 'zzzqqq-nonexistent', collection: 'episodic' },
      admin,
    );
    expect(missing.status).toBe(200);
    expect(missing.body.results).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Auth-relevant paths — caller-pinned personality + identity admin gate
// ---------------------------------------------------------------------------
describe('admin-service: caller-pinned personality self vs another identity', () => {
  const callerA = { user_id: 'agent-a', trusted: false, resolved: true } as const;

  it('service getPersonality resolves the caller record and the named identity separately', async () => {
    h.holder.db = FAKE_DB.asDb();
    process.env.PER_IDENTITY_PERSONALITY = '1';

    settings().docs.push({
      key: 'personality_config:agent-a',
      personality: 'analyst',
      source_weights: { vector_search: 6 },
      scoring: { relevance_multiplier: 2 },
      origin: 'identity',
      version: 2,
      updated_at: new Date('2026-10-01T00:00:00.000Z'),
    });
    settings().docs.push({
      key: 'personality_config:agent-b',
      personality: 'scholar',
      source_weights: { vector_search: 7 },
      scoring: { relevance_multiplier: 3 },
      origin: 'identity',
      version: 1,
      updated_at: new Date('2026-10-02T00:00:00.000Z'),
    });

    const own = await getPersonality(callerA, undefined);
    expect(own.status).toBe(200);
    expect(own.body.resolved_for).toBe('agent-a');
    expect(own.body.config.personality).toBe('analyst');

    const other = await getPersonality(callerA, 'agent-b');
    expect(other.status).toBe(200);
    expect(other.body.resolved_for).toBe('agent-b');
    expect(other.body.config.personality).toBe('scholar');
  });

  it('service putPersonality refuses an untrusted caller writing another identity (403, nothing stored)', async () => {
    h.holder.db = FAKE_DB.asDb();
    process.env.PER_IDENTITY_PERSONALITY = '1';

    const denied = await putPersonality(callerA, 'agent-b', { personality: 'analyst' });
    expect(denied.status).toBe(403);
    expect(denied.body.success).toBe(false);
    expect(denied.body.error).toContain('agent-b');
    expect(settings().docs.some((d) => String(d.key).startsWith('personality_config'))).toBe(false);

    const own = await putPersonality(callerA, 'agent-a', { personality: 'analyst' });
    expect(own.status).toBe(200);
    expect(own.body.resolved_for).toBe('agent-a');
    expect(settings().docs.some((d) => d.key === 'personality_config:agent-a')).toBe(true);
    expect(settings().docs.some((d) => d.key === 'personality_config:agent-b')).toBe(false);
  });

  it('route: a caller reads its own personality, and naming another identity is admin-gated', async () => {
    h.holder.db = FAKE_DB.asDb();

    const own = await call('GET', '/personality', { key: AGENT_A_KEY });
    expect(own.status).toBe(200);
    expect(own.body.resolved_for).toBe('agent-a');

    const otherWithClientKey = await call('GET', '/personality?user_id=agent-b', { key: AGENT_A_KEY });
    expect(otherWithClientKey.status).toBe(401);

    const otherWithAdminKey = await call('GET', '/personality?user_id=agent-b', { key: ADMIN_KEY });
    expect(otherWithAdminKey.status).toBe(200);
    expect(otherWithAdminKey.body.resolved_for).toBe('agent-b');
  });

  it('route: an untrusted PUT naming another identity is 401 and writes nothing', async () => {
    h.holder.db = FAKE_DB.asDb();

    const res = await call('PUT', '/personality?user_id=agent-b', {
      key: AGENT_A_KEY,
      body: { personality: 'analyst' },
    });
    expect(res.status).toBe(401);
    expect(settings().docs.some((d) => String(d.key).startsWith('personality_config'))).toBe(false);
  });
});

describe('admin-service: identity admin gate', () => {
  it('getIdentity requires the admin key for ?user_id= lookups', async () => {
    h.holder.db = FAKE_DB.asDb();
    const callerA = { user_id: 'agent-a', trusted: false, resolved: true };

    const denied = await getIdentity(callerA, 'agent-b', false);
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: 'Unauthorized', message: 'Admin API key required for ?user_id=' });

    const allowed = await getIdentity(callerA, 'agent-b', true);
    expect(allowed.status).toBe(200);
    expect(allowed.body.success).toBe(true);
    expect(allowed.body.identity.user_id).toBe('agent-b');
    expect(allowed.body.identity.name).toBe('agent-b');

    const self = await getIdentity(callerA, undefined, false);
    expect(self.status).toBe(200);
    expect(self.body.identity.user_id).toBe('agent-a');
  });

  it('putIdentity requires the admin key and writes the named record only when allowed', async () => {
    h.holder.db = FAKE_DB.asDb();

    const denied = await putIdentity(
      { name: 'Agent-B' },
      { isAdmin: false, requestedUserId: 'agent-b', method: 'PUT', path: '/api/v1/admin/identity' },
    );
    expect(denied.status).toBe(401);
    expect(denied.body).toEqual({ error: 'Unauthorized', message: 'Admin API key required' });
    expect(settings().docs).toHaveLength(0);

    const allowed = await putIdentity(
      { name: 'Agent-B', chosen_by: 'operator' },
      { isAdmin: true, requestedUserId: 'agent-b' },
    );
    expect(allowed.status).toBe(200);
    expect(allowed.body.success).toBe(true);
    expect(allowed.body.identity.user_id).toBe('agent-b');
    expect(allowed.body.identity.name).toBe('Agent-B');
    expect(settings().docs.find((d) => d.key === 'agent_identity:agent-b')?.value?.name).toBe('Agent-B');
    expect(settings().docs.some((d) => d.key === 'agent_identity')).toBe(false);

    const invalid = await putIdentity({ name: '' }, { isAdmin: true });
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({ success: false, error: 'name required (max 80 chars)' });
  });
});
