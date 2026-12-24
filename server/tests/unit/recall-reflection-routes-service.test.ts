/**
 * F2.9: recall-routes + reflection-routes service tests.
 *
 * Covers:
 *  - source assertions: recall-routes is a thin adapter (no imports from
 *    services/infrastructure|processing|memory, no MemoryManager) and keeps
 *    create_recall_routes + resolveRecallUserId + all 8 literal routes;
 *    reflection-routes drops the ReflectionStore/SleepConsolidationService
 *    imports, imports the orchestration service and keeps
 *    create_reflection_routes + all 7 literal routes;
 *  - recall resolveRecallUserId semantics (untrusted pinned to own identity,
 *    trusted may target a trimmed requested id);
 *  - a recall endpoint returning the expected shape through the service with
 *    mocked orchestration/synthesis dependencies;
 *  - reflection /journal and /nodes reading the store with the caller's
 *    user_id and clamping the limit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const reflectionStore = vi.hoisted(() => ({
  getJournals: vi.fn(),
  getLatestJournal: vi.fn(),
  getEmotionalContext: vi.fn(),
  getInsights: vi.fn(),
  getUnresolvedThreads: vi.fn(),
  getReflectionArc: vi.fn(),
  getAllReflectionNodes: vi.fn(),
}));

vi.mock('../../src/services/infrastructure/reflection-store.js', () => ({
  ReflectionStore: {
    get_instance: () => reflectionStore,
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
      findOne: async () => null,
      updateOne: async () => ({ acknowledged: true }),
      insertOne: async () => ({ acknowledged: true, insertedId: 'test-id' }),
      deleteMany: async () => ({ deletedCount: 0 }),
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

// Rate limiter fails open when Redis is unavailable.
vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

import { Hono } from 'hono';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_recall_routes, resolveRecallUserId } from '../../src/routes/recall-routes.js';
import { create_reflection_routes } from '../../src/routes/reflection-routes.js';
import { queryOrchestrationService } from '../../src/services/infrastructure/query-orchestration-service.js';
import { contextSynthesisService } from '../../src/services/processing/context-synthesis-service.js';
import { runWithCaller } from '../../src/utils/caller-identity.js';
import {
  clearClientKeyIdentities,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const recallRouteSource = readSource('src/routes/recall-routes.ts');
const reflectionRouteSource = readSource('src/routes/reflection-routes.ts');
const recallServiceSource = readSource('src/services/orchestration/recall-routes-service.ts');
const reflectionServiceSource = readSource('src/services/orchestration/reflection-routes-service.ts');

const AGENT_A_KEY = 'katra-agent-a-routes-service-f29-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/memory/recall', create_recall_routes());
app.route('/api/v1/reflection', create_reflection_routes());

const fakeAggregated = () => ({
  planId: 'plan-1',
  results: [],
  synthesis: { totalExecutionTime: 12, relevanceScore: 0, confidenceScore: 0, sources: [] },
  aggregatedData: {
    episodic: [{ id: 'evt-1', content: 'deployment notes' }],
    semantic: [{ id: 'fact-1' }],
    knowledge_graph: [{ id: 'node-1' }],
    assets: [],
  },
});

const fakeSynthesized = () => ({
  template: 'default',
  content: 'synthesized context',
  metadata: {
    totalSources: 3,
    relevanceScore: 0.8,
    confidenceScore: 0.7,
    compressionRatio: 1,
    synthesisTime: 3,
  },
  sections: [],
});

describe('source assertions — thin route adapters (F2.9)', () => {
  it('recall-routes has no service-layer imports and no MemoryManager', () => {
    expect(recallRouteSource).not.toMatch(
      /from\s+['"][^'"]*services\/(infrastructure|processing|memory)\//,
    );
    expect(recallRouteSource).not.toMatch(/import\s*\(\s*['"][^'"]*services\/(infrastructure|processing|memory)\//);
    expect(recallRouteSource).not.toContain('MemoryManager');
    expect(recallRouteSource).toContain(
      "from '../services/orchestration/recall-routes-service.js'",
    );
    expect(recallRouteSource).toContain('export const create_recall_routes');
    expect(recallRouteSource).toMatch(/export\s*\{[^}]*resolveRecallUserId[^}]*\}/);
  });

  it('recall-routes keeps all 8 literal route registrations', () => {
    const registrations = recallRouteSource.match(/\bapp\.(get|post|put|delete)\(/g) ?? [];
    expect(registrations).toHaveLength(8);
    expect(recallRouteSource).toContain("app.post('/remember'");
    expect(recallRouteSource).toContain("app.post('/'");
    expect(recallRouteSource).toContain("app.get('/session/:sessionId'");
    expect(recallRouteSource).toContain("app.get('/entity/:nodeId'");
    expect(recallRouteSource).toContain("app.post('/search'");
    expect(recallRouteSource).toContain("app.get('/timeline'");
    expect(recallRouteSource).toContain("app.get('/templates'");
    expect(recallRouteSource).toContain("app.get('/health'");
  });

  it('reflection-routes drops store/sleep imports, imports the service and keeps 7 routes', () => {
    expect(reflectionRouteSource).not.toContain('ReflectionStore');
    expect(reflectionRouteSource).not.toContain('SleepConsolidationService');
    expect(reflectionRouteSource).not.toMatch(
      /from\s+['"][^'"]*services\/(infrastructure|processing|memory)\//,
    );
    expect(reflectionRouteSource).toContain(
      "from '../services/orchestration/reflection-routes-service.js'",
    );
    expect(reflectionRouteSource).toContain('export const create_reflection_routes');
    expect(reflectionRouteSource).toContain("router.use('*', create_rate_limiter({ keyPrefix: 'reflection', max: 60, windowMs: 60_000 }))");
    expect(reflectionRouteSource).toContain("from '../middleware/katra-auth.js'");
    expect(reflectionRouteSource).toContain('createKatraAuthMiddleware(');

    const registrations = reflectionRouteSource.match(/\brouter\.(get|post|put|delete)\(/g) ?? [];
    expect(registrations).toHaveLength(7);
    expect(reflectionRouteSource).toContain("router.get('/journal'");
    expect(reflectionRouteSource).toContain("router.get('/journal/latest'");
    expect(reflectionRouteSource).toContain("router.get('/emotional-context/:entity'");
    expect(reflectionRouteSource).toContain("router.get('/insights'");
    expect(reflectionRouteSource).toContain("router.get('/unresolved'");
    expect(reflectionRouteSource).toContain("router.get('/arc/:entity'");
    expect(reflectionRouteSource).toContain("router.get('/nodes'");
  });

  it('services import their dependencies statically and never routes/mcp/composition', () => {
    expect(recallServiceSource).toContain(
      "import { queryOrchestrationService } from '../../services/infrastructure/query-orchestration-service.js'",
    );
    expect(recallServiceSource).toContain(
      "import { contextSynthesisService } from '../../services/processing/context-synthesis-service.js'",
    );
    expect(recallServiceSource).toContain(
      "import { MemoryManager } from '../../services/memory/memory-manager.js'",
    );
    expect(recallServiceSource).not.toMatch(/await\s+import\(\s*['"][^'"]*memory-manager/);
    expect(recallServiceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);
    expect(reflectionServiceSource).toContain(
      "import { ReflectionStore } from '../../services/infrastructure/reflection-store.js'",
    );
    expect(reflectionServiceSource).not.toContain('SleepConsolidationService');
    expect(reflectionServiceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);
  });
});

describe('resolveRecallUserId — caller pinning semantics', () => {
  it('untrusted caller is pinned to its own user_id regardless of the requested id', () => {
    runWithCaller({ user_id: 'agent-a', trusted: false }, () => {
      expect(resolveRecallUserId('victim')).toBe('agent-a');
      expect(resolveRecallUserId({ userId: 'victim' })).toBe('agent-a');
      expect(resolveRecallUserId(undefined)).toBe('agent-a');
    });
  });

  it('trusted caller may target another user via a non-empty requested id (trimmed)', () => {
    runWithCaller({ user_id: 'katra', trusted: true }, () => {
      expect(resolveRecallUserId('  victim  ')).toBe('victim');
      expect(resolveRecallUserId('')).toBe('katra');
      expect(resolveRecallUserId('   ')).toBe('katra');
      expect(resolveRecallUserId(undefined)).toBe('katra');
    });
  });
});

describe('recall endpoint via the thin route + service', () => {
  let buildQueryPlanSpy: any;

  beforeEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');

    buildQueryPlanSpy = vi
      .spyOn(queryOrchestrationService, 'buildQueryPlan')
      .mockImplementation(async (informationNeed: string, context: Record<string, unknown> = {}) => ({
        id: 'plan-1',
        informationNeed,
        context,
        queries: [],
        priority: 1,
        estimatedCost: 0,
      }));
    vi.spyOn(queryOrchestrationService, 'executeCoordinatedQueries').mockResolvedValue(
      fakeAggregated() as any,
    );
    vi.spyOn(contextSynthesisService, 'synthesizeContext').mockResolvedValue(
      fakeSynthesized() as any,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  it('POST /remember returns the expected shape and pins the caller identity', async () => {
    const res = await app.request('http://localhost/api/v1/memory/recall/remember', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AGENT_A_KEY}`,
      },
      body: JSON.stringify({
        query: 'recent notes about deployment',
        sessionId: 'sess-1',
        userId: 'victim',
        user_id: 'victim',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.isMemoryQuery).toBe(false);
    expect(body.data.context).toEqual(fakeSynthesized());
    expect(body.data.sources).toEqual({
      episodic: 1,
      semantic: 1,
      knowledge: 1,
      crossSession: 0,
    });
    expect(body.data.performance).toEqual({
      totalExecutionTime: 15,
      relevanceScore: 0.8,
      confidenceScore: 0.7,
    });
    expect(buildQueryPlanSpy).toHaveBeenCalledWith(
      'recent notes about deployment',
      {
        sessionId: 'sess-1',
        userId: 'agent-a',
        isMemoryQuery: false,
        queryType: 'comprehensive_recall',
      },
    );
  });

  it('POST /remember rejects a missing query with 400', async () => {
    const res = await app.request('http://localhost/api/v1/memory/recall/remember', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AGENT_A_KEY}`,
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Query is required and must be a string',
    });
  });
});

describe('reflection endpoints via the thin route + service', () => {
  beforeEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
    reflectionStore.getJournals.mockReset();
    reflectionStore.getAllReflectionNodes.mockReset();
    reflectionStore.getLatestJournal.mockReset();
    reflectionStore.getEmotionalContext.mockReset();
    reflectionStore.getInsights.mockReset();
    reflectionStore.getUnresolvedThreads.mockReset();
    reflectionStore.getReflectionArc.mockReset();
  });

  afterEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  it('GET /journal calls the store with the caller user_id and clamps the limit', async () => {
    reflectionStore.getJournals.mockResolvedValue([{ id: 'j-1', period_type: 'daily' }]);

    const res = await app.request('http://localhost/api/v1/reflection/journal?limit=200', {
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      count: 1,
      journals: [{ id: 'j-1', period_type: 'daily' }],
    });
    expect(reflectionStore.getJournals).toHaveBeenCalledWith('agent-a', {
      periodType: undefined,
      limit: 100,
      from: undefined,
      to: undefined,
    });
  });

  it('GET /nodes calls the store with the caller user_id', async () => {
    reflectionStore.getAllReflectionNodes.mockResolvedValue([{ entity: 'deployment' }]);

    const res = await app.request('http://localhost/api/v1/reflection/nodes', {
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      count: 1,
      nodes: [{ entity: 'deployment' }],
    });
    expect(reflectionStore.getAllReflectionNodes).toHaveBeenCalledWith('agent-a');
  });

  it('store errors map to the original 500 response', async () => {
    reflectionStore.getAllReflectionNodes.mockRejectedValue(new Error('db down'));

    const res = await app.request('http://localhost/api/v1/reflection/nodes', {
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: 'Internal server error' });
  });
});
