/**
 * Security integration tests: auth / scope / tenant enforcement (F6.6)
 *
 * Boots the REAL Hono app stack — createCallerAuthMiddleware +
 * createKatraAuthMiddleware + memory/reflection/graph routes — over a
 * tenant-aware FakeDb backing store, and proves the whole request path is
 * fail-safe end to end:
 *  - unauthenticated requests are rejected when a key is configured;
 *  - untrusted callers (client-key identity) are pinned to their own user_id
 *    on every legacy memory-route endpoint, whatever body/query/path they
 *    supply;
 *  - trusted callers (admin key) may still target another user;
 *  - reflection reads are isolated per caller identity;
 *  - multi-tenant mode routes each tenant key to its own database, rejects
 *    unknown tenant keys, and gives the admin key the default database only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Shared tenant-aware FakeDb registry. The connection mocks below resolve the
// database from the REAL tenant AsyncLocalStorage context.
const dbState = vi.hoisted(() => ({
  fakes: new Map<string, any>(),
}));

async function connectionMock() {
  const { FakeDb } = await import('../helpers/fake-mongo.js');
  const { getTenantContext } = await import('../../src/kernel/tenant/tenant-context.js');
  const dbFor = (name: string) => {
    if (!dbState.fakes.has(name)) dbState.fakes.set(name, new FakeDb());
    return dbState.fakes.get(name);
  };
  return {
    get_database: () => dbFor(getTenantContext()?.database_name ?? 'katra_default').asDb(),
    is_database_connected: () => true,
    connect_to_mongodb: async () => null,
    close_connection: async () => {},
    get_connection_error: () => null,
    get_pool_health: () => ({
      connected: true,
      currentActiveConnections: 0,
      maxConnectionsObserved: 0,
      totalConnectionsCreated: 0,
      totalConnectionsClosed: 0,
      connectionError: null,
    }),
    get_client: () => null,
  };
}

vi.mock('../../src/kernel/platform/connection.js', connectionMock);
vi.mock('../../src/database/connection.js', connectionMock);

vi.mock('../../src/kernel/tenant/tenant-service.js', () => ({
  resolveTenant: async (apiKey: string) => {
    if (apiKey === 'tenant-a-key') {
      return { tenant_id: 'tnt_a', database_name: 'katra_tnt_a', plan: 'pro' };
    }
    if (apiKey === 'tenant-b-key') {
      return { tenant_id: 'tnt_b', database_name: 'katra_tnt_b', plan: 'pro' };
    }
    return null;
  },
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

import { Hono } from 'hono';
import { FakeDb } from '../helpers/fake-mongo.js';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_memory_routes } from '../../src/routes/memory-routes.js';
import { create_reflection_routes } from '../../src/routes/reflection-routes.js';
import { create_knowledge_graph_routes } from '../../src/routes/graph-routes.js';
import { working_memory_service } from '../../src/services/memory/working-memory-service.js';
import { learning_feedback_service } from '../../src/services/processing/learning-feedback-service.js';
import { temporalPatternDetector } from '../../src/services/infrastructure/temporal-pattern-detector.js';
import { timeBlockSummarizer } from '../../src/services/processing/time-block-summarizer.js';
import {
  DEFAULT_USER_ID,
  invalidateScopeCache,
} from '../../src/services/memory/memory-scope-service.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const ALICE_KEY = 'katra-alice-auth-scope-tenant-key';
const BOB_KEY = 'katra-bob-auth-scope-tenant-key';
const ADMIN_KEY = 'katra-admin-auth-scope-tenant-key';
const TENANT_A_KEY = 'tenant-a-key';
const TENANT_B_KEY = 'tenant-b-key';
const UNKNOWN_KEY = 'not-a-tenant-key';

const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];
const savedEnv: Record<string, string | undefined> = Object.fromEntries(
  envNames.map(name => [name, process.env[name]]),
);
const savedMultiTenant = process.env.MULTI_TENANT;

function restoreEnv() {
  for (const name of envNames) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
}

function restoreMultiTenant() {
  if (savedMultiTenant === undefined) delete process.env.MULTI_TENANT;
  else process.env.MULTI_TENANT = savedMultiTenant;
}

const dbFor = (name: string): FakeDb => {
  if (!dbState.fakes.has(name)) dbState.fakes.set(name, new FakeDb());
  return dbState.fakes.get(name) as FakeDb;
};

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/memory', create_memory_routes());
app.route('/api/v1/reflection', create_reflection_routes());
app.route('/api/v1/memory/enhance', create_knowledge_graph_routes());

async function request(
  path: string,
  init: { method?: string; key?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.key) headers['Authorization'] = `Bearer ${init.key}`;
  return app.request(`http://localhost${path}`, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

function seedDefaultDb() {
  const db = dbFor('katra_default');
  db.collection('episodic_events').docs.push(
    {
      _id: 'ev-a',
      user_id: 'alice',
      timestamp: new Date(),
      content: { message: 'alice-episode' },
      event_type: 'conversation',
    },
    {
      _id: 'ev-b',
      user_id: 'bob',
      timestamp: new Date(),
      content: { message: 'bob-episode' },
      event_type: 'conversation',
    },
  );
  db.collection('semantic_facts').docs.push(
    {
      _id: 'fact-a',
      user_id: 'alice',
      content: 'alice-fact',
      confidence: 0.9,
      created_at: new Date(),
    },
    {
      _id: 'fact-b',
      user_id: 'bob',
      content: 'bob-fact',
      confidence: 0.8,
      created_at: new Date(),
    },
  );
  db.collection('knowledge_nodes').docs.push(
    {
      _id: 'node-a',
      user_id: 'alice',
      type: 'concept',
      properties: { name: 'Alice Node', description: 'alice node' },
      created_at: new Date(),
      updated_at: new Date(),
    },
    {
      _id: 'node-b',
      user_id: 'bob',
      type: 'concept',
      properties: { name: 'Bob Node', description: 'bob node' },
      created_at: new Date(),
      updated_at: new Date(),
    },
  );
  db.collection('reflective_journals').docs.push(
    {
      _id: 'journal-a',
      user_id: 'alice',
      period_type: 'daily',
      period_start: new Date(),
      content: 'alice-journal',
    },
    {
      _id: 'journal-b',
      user_id: 'bob',
      period_type: 'daily',
      period_start: new Date(),
      content: 'bob-journal',
    },
  );
}

function seedTenantDb(name: string, id: string, message: string) {
  dbFor(name).collection('episodic_events').docs.push({
    _id: id,
    user_id: DEFAULT_USER_ID,
    timestamp: new Date(),
    content: { message },
    event_type: 'conversation',
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  clearClientKeyIdentities();
  dbState.fakes.clear();
  for (const name of envNames) delete process.env[name];

  // Both env keys point at the same admin key so "Bearer <MCP_API_KEY>" is a
  // trusted caller in single- and multi-tenant modes.
  process.env.MCP_API_KEY = ADMIN_KEY;
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys();

  registerClientKeyIdentity(hashApiKey(ALICE_KEY), 'alice');
  registerClientKeyIdentity(hashApiKey(BOB_KEY), 'bob');
  // Route-level createKatraAuthMiddleware resolves a client-key caller even in
  // multi-tenant mode; tenant keys are mapped to the local identity so the
  // tenant's own data (stored under DEFAULT_USER_ID) is readable.
  registerClientKeyIdentity(hashApiKey(TENANT_A_KEY), DEFAULT_USER_ID);
  registerClientKeyIdentity(hashApiKey(TENANT_B_KEY), DEFAULT_USER_ID);

  invalidateScopeCache();
  seedDefaultDb();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearClientKeyIdentities();
  restoreEnv();
  restoreMultiTenant();
  dbState.fakes.clear();
});

describe('authentication — configured key rejects unauthenticated callers', () => {
  it('rejects keyless GET /memory/episodic/events and /reflection/journal with 401', async () => {
    const events = await app.request('http://localhost/api/v1/memory/episodic/events');
    expect(events.status).toBe(401);

    const journal = await app.request('http://localhost/api/v1/reflection/journal');
    expect(journal.status).toBe(401);
  });
});

describe('untrusted caller — every legacy memory endpoint pins to the caller identity', () => {
  it('GET /episodic/events ignores ?user_id=bob and returns only alice events', async () => {
    const res = await request('/api/v1/memory/episodic/events?user_id=bob', { key: ALICE_KEY });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('alice-episode');
    expect(text).not.toContain('bob-episode');
  });

  it('POST /episodic/search pins the episodic_events find filter to alice', async () => {
    const episodic = dbFor('katra_default').collection('episodic_events');
    const findSpy = vi.spyOn(episodic, 'find');

    const res = await request('/api/v1/memory/episodic/search', {
      key: ALICE_KEY,
      body: { user_id: 'bob', query: 'episode' },
    });
    expect(res.status).toBe(200);
    expect(findSpy).toHaveBeenCalled();
    for (const call of findSpy.mock.calls) {
      const filter = call[0] as Record<string, any>;
      expect(filter.user_id).toBe('alice');
      expect(JSON.stringify(filter)).not.toContain('bob');
    }
  });

  it('GET /analytics/:user_id ignores the path user_id and requests analytics for alice', async () => {
    const analyticsSpy = vi
      .spyOn(learning_feedback_service, 'get_learning_analytics')
      .mockResolvedValue({
        interaction_summary: {},
        quality_trends: {},
        learning_patterns: [],
        consolidation_history: {},
        recommendations: [],
      } as any);

    const res = await request('/api/v1/memory/analytics/bob', { key: ALICE_KEY });
    expect(res.status).toBe(200);
    expect(analyticsSpy).toHaveBeenCalled();
    expect(analyticsSpy.mock.calls[0][0]).toBe('alice');
  });

  it('POST /detect-patterns ignores body.user_id=bob and targets alice', async () => {
    const detectSpy = vi
      .spyOn(temporalPatternDetector, 'detectPatterns')
      .mockResolvedValue({
        recurring_topics: [],
        session_rhythm: {
          most_active_days: [],
          long_session_days: [],
          short_session_days: [],
          active_percentage: 0,
          pattern_description: 'no data',
        },
        topic_regressions: [],
        dormant_topics: [],
        detected_at: new Date(),
      });

    const res = await request('/api/v1/memory/detect-patterns', {
      key: ALICE_KEY,
      body: { user_id: 'bob' },
    });
    expect(res.status).toBe(200);
    expect(detectSpy).toHaveBeenCalled();
    expect(detectSpy.mock.calls[0][0]).toMatchObject({ user_id: 'alice' });
  });

  it('POST /consolidate ignores body.user_id=bob and consolidates for alice', async () => {
    const consolidateSpy = vi
      .spyOn(learning_feedback_service, 'consolidate_memories_from_patterns')
      .mockResolvedValue({
        consolidated_memories: 0,
        created_semantic_facts: 0,
        strengthened_relationships: 0,
        identified_patterns: 0,
        quality_improvements: 0,
        processing_time_ms: 0,
        confidence_improvements: {},
      });

    const res = await request('/api/v1/memory/consolidate', {
      key: ALICE_KEY,
      body: { user_id: 'bob' },
    });
    expect(res.status).toBe(200);
    expect(consolidateSpy).toHaveBeenCalledWith('alice');
  });

  it('working-memory GET/POST/DELETE always pass alice as the user id', async () => {
    const getSpy = vi
      .spyOn(working_memory_service, 'get_session_memory')
      .mockResolvedValue([]);
    const storeSpy = vi
      .spyOn(working_memory_service, 'store')
      .mockResolvedValue('wm-item-1');

    const getRes = await request('/api/v1/memory/working/sess-1?user_id=bob', { key: ALICE_KEY });
    expect(getRes.status).toBe(200);
    expect(getSpy.mock.calls[0][0]).toBe('alice');
    expect(getSpy.mock.calls[0][1]).toBe('sess-1');

    const postRes = await request('/api/v1/memory/working', {
      key: ALICE_KEY,
      body: { session_id: 'sess-1', content: 'x', user_id: 'bob' },
    });
    expect(postRes.status).toBe(201);
    expect(storeSpy.mock.calls[0][0]).toBe('alice');
    expect(storeSpy.mock.calls[0][1]).toBe('sess-1');

    const delRes = await request('/api/v1/memory/working/sess-1', {
      key: ALICE_KEY,
      method: 'DELETE',
    });
    expect(delRes.status).toBe(200);
    const lastGetCall = getSpy.mock.calls.at(-1)!;
    expect(lastGetCall[0]).toBe('alice');
    expect(lastGetCall[1]).toBe('sess-1');
  });

  it('GET /time-block-summaries ignores ?user_id=bob and reads alice summaries', async () => {
    const summariesSpy = vi
      .spyOn(timeBlockSummarizer, 'getTimeBlockSummaries')
      .mockResolvedValue([]);

    const res = await request('/api/v1/memory/time-block-summaries?user_id=bob', {
      key: ALICE_KEY,
    });
    expect(res.status).toBe(200);
    expect(summariesSpy).toHaveBeenCalled();
    expect(summariesSpy.mock.calls[0][0]).toBe('alice');
  });

  it('POST /synthesize pins episodic and semantic reads to alice', async () => {
    vi.spyOn(working_memory_service, 'get_session_memory').mockResolvedValue([]);
    const db = dbFor('katra_default');
    const episodicFind = vi.spyOn(db.collection('episodic_events'), 'find');
    const semanticFind = vi.spyOn(db.collection('semantic_facts'), 'find');

    const res = await request('/api/v1/memory/synthesize', {
      key: ALICE_KEY,
      body: { user_id: 'bob', session_id: 'sess-1', query: 'episode' },
    });
    expect(res.status).toBe(200);

    expect(episodicFind).toHaveBeenCalled();
    expect((episodicFind.mock.calls[0][0] as Record<string, any>).user_id).toBe('alice');
    expect(semanticFind).toHaveBeenCalled();
    expect((semanticFind.mock.calls[0][0] as Record<string, any>).user_id).toBe('alice');
  });

  it('POST /summarize-time-blocks ignores body.user_id=bob and summarizes alice blocks', async () => {
    const summarizeSpy = vi
      .spyOn(timeBlockSummarizer, 'summarizeTimeBlocks')
      .mockResolvedValue({
        blocks_processed: 0,
        blocks_skipped: 0,
        summaries_generated: 0,
        summaries: [],
      });

    const res = await request('/api/v1/memory/summarize-time-blocks', {
      key: ALICE_KEY,
      body: { user_id: 'bob' },
    });
    expect(res.status).toBe(200);
    expect(summarizeSpy).toHaveBeenCalled();
    expect(summarizeSpy.mock.calls[0][0]).toMatchObject({ user_id: 'alice' });
  });

  it('POST /feedback/interaction attributes the outcome to alice', async () => {
    const outcomeSpy = vi
      .spyOn(learning_feedback_service, 'process_interaction_outcome')
      .mockResolvedValue({
        learning_extracted: true,
        quality_updates: 0,
        patterns_identified: 0,
        consolidation_triggered: false,
      });

    const res = await request('/api/v1/memory/feedback/interaction', {
      key: ALICE_KEY,
      body: {
        user_input: 'hello',
        agent_response: 'hi',
        user_id: 'bob',
        context_data: { user_id: 'bob', session_id: 'sess-1' },
      },
    });
    expect(res.status).toBe(200);
    expect(outcomeSpy).toHaveBeenCalled();
    expect(outcomeSpy.mock.calls[0][0].user_id).toBe('alice');
  });
});

describe('trusted caller — admin key may target another user', () => {
  it('GET /episodic/events?user_id=bob returns bob events for the admin key', async () => {
    const res = await request('/api/v1/memory/episodic/events?user_id=bob', { key: ADMIN_KEY });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('bob-episode');
  });

  it('GET /analytics/bob targets bob for the admin key (pinning does not over-restrict)', async () => {
    const analyticsSpy = vi
      .spyOn(learning_feedback_service, 'get_learning_analytics')
      .mockResolvedValue({} as any);

    const res = await request('/api/v1/memory/analytics/bob', { key: ADMIN_KEY });
    expect(res.status).toBe(200);
    expect(analyticsSpy).toHaveBeenCalled();
    expect(analyticsSpy.mock.calls[0][0]).toBe('bob');
  });
});

describe('cross-identity isolation — reflection routes', () => {
  it('GET /reflection/journal returns only the caller-owned journal', async () => {
    const res = await request('/api/v1/reflection/journal?user_id=bob', { key: ALICE_KEY });
    expect(res.status).toBe(200);
    const body = await res.json();
    const text = JSON.stringify(body);
    expect(text).toContain('alice-journal');
    expect(text).not.toContain('bob-journal');
    expect(body.journals).toHaveLength(1);
    expect(body.journals[0].user_id).toBe('alice');
  });
});

describe('multi-tenant isolation — database-per-tenant routing', () => {
  beforeEach(() => {
    process.env.MULTI_TENANT = 'true';
    seedTenantDb('katra_tnt_a', 'ev-ta', 'tenant-a-secret');
    seedTenantDb('katra_tnt_b', 'ev-tb', 'tenant-b-secret');
  });

  afterEach(() => {
    restoreMultiTenant();
  });

  it('tenant-a-key reads only tenant A data', async () => {
    const res = await request('/api/v1/memory/episodic/events', { key: TENANT_A_KEY });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('tenant-a-secret');
    expect(text).not.toContain('tenant-b-secret');
    expect(text).not.toContain('alice-episode');
  });

  it('tenant-b-key reads only tenant B data', async () => {
    const res = await request('/api/v1/memory/episodic/events', { key: TENANT_B_KEY });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('tenant-b-secret');
    expect(text).not.toContain('tenant-a-secret');
    expect(text).not.toContain('alice-episode');
  });

  it('a tenant-key caller is still pinned to its own identity inside the tenant db', async () => {
    const res = await request('/api/v1/memory/episodic/events?user_id=alice', {
      key: TENANT_A_KEY,
    });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('tenant-a-secret');
    expect(text).not.toContain('tenant-b-secret');
  });

  it('an unknown tenant key is rejected with 401', async () => {
    const res = await request('/api/v1/memory/episodic/events', { key: UNKNOWN_KEY });
    expect(res.status).toBe(401);
  });

  it('the admin key reads the default database, not a tenant database', async () => {
    const res = await request('/api/v1/memory/episodic/events?user_id=alice', {
      key: ADMIN_KEY,
    });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('alice-episode');
    expect(text).not.toContain('tenant-a-secret');
    expect(text).not.toContain('tenant-b-secret');
  });

  it('a POST write with tenant-a-key lands in tenant A and is invisible to tenant B', async () => {
    const write = await request('/api/v1/memory/episodic/events', {
      key: TENANT_A_KEY,
      body: { event_type: 'x', content: 'tenant-a-write' },
    });
    expect(write.status).toBe(201);

    const docsA = dbFor('katra_tnt_a').collection('episodic_events').docs;
    expect(docsA.some(doc => doc.content === 'tenant-a-write')).toBe(true);

    const docsB = dbFor('katra_tnt_b').collection('episodic_events').docs;
    expect(docsB.some(doc => doc.content === 'tenant-a-write')).toBe(false);

    const readB = await request('/api/v1/memory/episodic/events', { key: TENANT_B_KEY });
    expect(readB.status).toBe(200);
    expect(JSON.stringify(await readB.json())).not.toContain('tenant-a-write');
  });
});
