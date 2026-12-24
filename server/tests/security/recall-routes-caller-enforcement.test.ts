/**
 * Security tests: REST recall caller + scope enforcement (F0.2 / K13)
 *
 * Untrusted callers may only read their own memories — any userId / user_id
 * supplied in the body or query string is ignored and replaced with the
 * resolved caller identity. Trusted callers (loopback / admin key) may still
 * target another user. The query plan is spied so the test asserts what the
 * orchestration layer receives without a live MongoDB or LLM.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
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

import { Hono } from 'hono';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_recall_routes } from '../../src/routes/recall-routes.js';
import { queryOrchestrationService } from '../../src/services/infrastructure/query-orchestration-service.js';
import { contextSynthesisService } from '../../src/services/processing/context-synthesis-service.js';
import {
  ensureApiKeys,
  registerClientKeyIdentity,
  clearClientKeyIdentities,
  hashApiKey,
} from '../../src/utils/api-key-manager.js';

const AGENT_A_KEY = 'katra-agent-a-recall-enforcement-key';
const LEGACY_MCP_KEY = 'katra-mcp-legacy-recall-enforcement-key';
const ADMIN_KEY = 'katra-admin-recall-enforcement-key';

const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/memory/recall', create_recall_routes());

let buildQueryPlanSpy: any;

const fakeAggregated = () => ({
  planId: 'plan-1',
  results: [],
  synthesis: { totalExecutionTime: 0, relevanceScore: 0, confidenceScore: 0, sources: [] },
  aggregatedData: { episodic: [], semantic: [], knowledge_graph: [], assets: [] },
});

const fakeSynthesized = () => ({
  template: 'default',
  content: 'synthesized context',
  metadata: { totalSources: 0, relevanceScore: 0, confidenceScore: 0, compressionRatio: 1, synthesisTime: 0 },
  sections: [],
});

async function request(
  path: string,
  init: { method?: string; key?: string; body?: unknown } = {}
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

function lastContext(): Record<string, any> {
  const call = buildQueryPlanSpy.mock.calls.at(-1);
  expect(call, 'buildQueryPlan must have been called').toBeDefined();
  return call![1] as Record<string, any>;
}

describe('REST recall — caller + scope enforcement', () => {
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
    vi.spyOn(queryOrchestrationService, 'executeCoordinatedQueries').mockResolvedValue(fakeAggregated() as any);
    vi.spyOn(contextSynthesisService, 'synthesizeContext').mockResolvedValue(fakeSynthesized() as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  it('POST /remember pins an untrusted caller to their own user_id', async () => {
    const res = await request('/api/v1/memory/recall/remember', {
      key: AGENT_A_KEY,
      body: { query: 'find my notes', sessionId: 'sess-1', userId: 'victim', user_id: 'victim' },
    });
    expect(res.status).toBe(200);
    expect(lastContext().userId).toBe('agent-a');
  });

  it('POST / ignores a victim context.userId for untrusted callers', async () => {
    const res = await request('/api/v1/memory/recall', {
      key: AGENT_A_KEY,
      body: { informationNeed: 'recent history timeline', context: { userId: 'victim' } },
    });
    expect(res.status).toBe(200);
    expect(lastContext().userId).toBe('agent-a');
  });

  it('POST /search ignores victim userId and user_id for untrusted callers', async () => {
    const res = await request('/api/v1/memory/recall/search', {
      key: AGENT_A_KEY,
      body: { query: 'notes', userId: 'victim', user_id: 'victim' },
    });
    expect(res.status).toBe(200);
    expect(lastContext().userId).toBe('agent-a');
  });

  it('GET /session/:sessionId ignores a victim query userId', async () => {
    const res = await request('/api/v1/memory/recall/session/sess-1?userId=victim', {
      key: AGENT_A_KEY,
    });
    expect(res.status).toBe(200);
    expect(lastContext()).toMatchObject({ sessionId: 'sess-1', userId: 'agent-a' });
  });

  it('GET /entity/:nodeId ignores a victim query userId', async () => {
    const res = await request('/api/v1/memory/recall/entity/node-1?userId=victim', {
      key: AGENT_A_KEY,
    });
    expect(res.status).toBe(200);
    expect(lastContext()).toMatchObject({ entityId: 'node-1', userId: 'agent-a' });
  });

  it('GET /timeline pins userId to the caller even when the query asks for a victim', async () => {
    const res = await request('/api/v1/memory/recall/timeline?userId=victim', {
      key: AGENT_A_KEY,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(lastContext().userId).toBe('agent-a');
    expect(body.data.filters.userId).toBe('agent-a');
  });

  it('trusted admin caller may target another user via request parameters', async () => {
    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    await ensureApiKeys();

    const res = await request('/api/v1/memory/recall/search', {
      key: ADMIN_KEY,
      body: { query: 'notes', userId: 'victim' },
    });
    expect(res.status).toBe(200);
    expect(lastContext().userId).toBe('victim');
  });
});
