/**
 * F2.8: memory-routes service tests.
 *
 * Covers:
 *  - source assertions: the route is a thin Hono adapter (no get_database,
 *    no get_redis_client, no .collection(, no memory/processing/infrastructure
 *    service imports) that imports the service and keeps create_memory_routes,
 *    the auth middleware and all 25 literal route registrations; the service
 *    imports the connection compat shims and never routes/mcp/composition;
 *  - POST /episodic/events caller enforcement (untrusted own user vs foreign
 *    403) and resolveWriteScope defaults (shared_id my-team, private opt-out,
 *    explicit shared_id) plus the inter-agent Redis publish;
 *  - debug endpoints return the disabled 403 response when
 *    KATRA_ENABLE_DEBUG_ENDPOINTS was not 'true' at module load;
 *  - read endpoints return the service's { status, body } envelope and scope
 *    untrusted callers to their own data.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

vi.hoisted(() => {
  delete process.env.KATRA_ENABLE_DEBUG_ENDPOINTS;
});

const redisState = vi.hoisted(() => ({
  publishes: [] as Array<{ channel: string; message: string }>,
  client: null as any,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => redisState.client,
  is_redis_healthy: () => false,
}));

import { Hono } from 'hono';
import { FakeDb } from '../helpers/fake-mongo.js';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_memory_routes } from '../../src/routes/memory-routes.js';
import {
  clearWorkingMemory,
  createTestSessionData,
  getDebugCounts,
  getDebugNodes,
  getDebugRelationships,
  getSemanticFacts,
  repairUserIds,
  runCompleteDemo,
  storeEpisodicEvent,
} from '../../src/services/orchestration/memory-routes-service.js';
import {
  clearClientKeyIdentities,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'operator', trusted: true };
const untrusted: CallerIdentity = { user_id: 'agent-a', trusted: false };

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const routesSource = readSource('src/routes/memory-routes.ts');
const serviceSource = readSource('src/services/orchestration/memory-routes-service.ts');

const AGENT_A_KEY = 'katra-agent-a-memory-routes-service-test-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/memory', create_memory_routes());

async function postEventWithKey(key: string, body: Record<string, unknown>) {
  return app.request('http://localhost/api/v1/memory/episodic/events', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(body),
  });
}

const validEvent = (extra: Record<string, unknown> = {}) => ({
  session_id: 'sess-f28-1',
  event_type: 'user_message',
  content: 'hello from the memory-routes service test',
  ...extra,
});

beforeEach(() => {
  FAKE_DB.reset();
  redisState.publishes = [];
  redisState.client = null;
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of envNames) delete process.env[name];
  redisState.client = null;
});

describe('source assertions — thin route adapter (F2.8)', () => {
  it('the route has no direct DB/Redis access and no service-layer imports', () => {
    expect(routesSource).not.toContain('get_database');
    expect(routesSource).not.toContain('get_redis_client');
    expect(routesSource).not.toMatch(/\.collection\(/);
    expect(routesSource).not.toMatch(/from\s+['"][^'"]*database\//);
    expect(routesSource).not.toMatch(/from\s+['"][^'"]*services\/(memory|processing|infrastructure)\//);
  });

  it('the route imports the service and keeps create_memory_routes + auth middleware', () => {
    expect(routesSource).toContain("from '../services/orchestration/memory-routes-service.js'");
    expect(routesSource).toContain('export const create_memory_routes');
    expect(routesSource).toContain("router.use('*'");
    expect(routesSource).toContain("from '../middleware/katra-auth.js'");
    expect(routesSource).toContain('createKatraAuthMiddleware(');
  });

  it('the route keeps all 25 literal route registrations', () => {
    const registrations = routesSource.match(/\brouter\.(get|post|delete|put)\(/g) ?? [];
    expect(registrations).toHaveLength(25);
    expect(routesSource).toContain("router.get('/health'");
    expect(routesSource).toContain("router.post('/working'");
    expect(routesSource).toContain("router.get('/working/:session_id'");
    expect(routesSource).toContain("router.delete('/working/:session_id'");
    expect(routesSource).toContain("router.post('/feedback/interaction'");
    expect(routesSource).toContain("router.get('/analytics/:user_id'");
    expect(routesSource).toContain("router.post('/consolidate'");
    expect(routesSource).toContain("router.get('/stats/database'");
    expect(routesSource).toContain("router.post('/episodic/events'");
    expect(routesSource).toContain("router.post('/episodic/search'");
    expect(routesSource).toContain("router.get('/episodic/events'");
    expect(routesSource).toContain("router.post('/synthesize'");
    expect(routesSource).toContain("router.post('/summarize-time-blocks'");
    expect(routesSource).toContain("router.get('/time-block-summaries'");
    expect(routesSource).toContain("router.post('/detect-patterns'");
    expect(routesSource).toContain("router.post('/demo/complete'");
    expect(routesSource).toContain("router.get('/stats'");
    expect(routesSource).toContain("router.post('/repair/user-ids'");
    expect(routesSource).toContain("router.get('/debug/counts'");
    expect(routesSource).toContain("router.get('/status'");
    expect(routesSource).toContain("router.get('/knowledge-graph'");
    expect(routesSource).toContain("router.get('/debug-nodes'");
    expect(routesSource).toContain("router.get('/debug-relationships'");
    expect(routesSource).toContain("router.post('/create-test-session-data'");
    expect(routesSource).toContain("router.get('/semantic/facts'");
  });

  it('the service imports the connection compat shims and never routes/mcp/composition', () => {
    expect(serviceSource).toContain("from '../../database/connection.js'");
    expect(serviceSource).toContain("from '../../database/redis-connection.js'");
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);
  });

  it('the debug gate is module-load gated on KATRA_ENABLE_DEBUG_ENDPOINTS === true', () => {
    expect(routesSource).toContain("process.env.KATRA_ENABLE_DEBUG_ENDPOINTS === 'true'");
    expect(serviceSource).toContain("process.env.KATRA_ENABLE_DEBUG_ENDPOINTS === 'true'");
  });
});

describe('POST /episodic/events — caller enforcement and write scope', () => {
  it('untrusted caller writing ANOTHER user_id is rejected with 403 and inserts nothing', async () => {
    const result = await storeEpisodicEvent(untrusted, validEvent({ user_id: 'agent-b' }));
    expect(result.status).toBe(403);
    expect(result.body).toEqual({
      success: false,
      error: "Forbidden: caller 'agent-a' may not write events for user 'agent-b'",
    });
    expect(FAKE_DB.collection('episodic_events').docs).toHaveLength(0);
  });

  it('untrusted caller writing their OWN user_id is allowed and attributed', async () => {
    const result = await storeEpisodicEvent(untrusted, validEvent({ user_id: 'agent-a' }));
    expect(result.status).toBe(201);
    expect(result.body.success).toBe(true);
    expect(result.body.message).toBe('Episodic event stored successfully');

    const docs = FAKE_DB.collection('episodic_events').docs;
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      id: result.body.event_id,
      user_id: 'agent-a',
      session_id: 'sess-f28-1',
      event_type: 'user_message',
      shared_id: 'my-team',
      metadata: { processed: false },
    });
    expect(typeof docs[0].content_hash).toBe('string');
    expect(typeof docs[0].idempotency_key).toBe('string');
  });

  it('resolveWriteScope defaults the event to shared_id my-team while keeping the writer user_id', async () => {
    const result = await storeEpisodicEvent(untrusted, validEvent());
    expect(result.status).toBe(201);
    const doc = FAKE_DB.collection('episodic_events').docs[0];
    expect(doc.user_id).toBe('agent-a');
    expect(doc.shared_id).toBe('my-team');
  });

  it('private: true opts out of the shared scope entirely', async () => {
    const result = await storeEpisodicEvent(untrusted, validEvent({ private: true }));
    expect(result.status).toBe(201);
    const doc = FAKE_DB.collection('episodic_events').docs[0];
    expect(doc).not.toHaveProperty('shared_id');
    expect(doc.user_id).toBe('agent-a');
  });

  it('an untrusted caller cannot choose another shared scope; a trusted caller can', async () => {
    const untrustedResult = await storeEpisodicEvent(untrusted, validEvent({ shared_id: 'team-x' }));
    expect(untrustedResult.status).toBe(201);
    expect(FAKE_DB.collection('episodic_events').docs[0].shared_id).toBe('my-team');

    FAKE_DB.reset();
    const trustedResult = await storeEpisodicEvent(trusted, validEvent({ shared_id: 'team-x' }));
    expect(trustedResult.status).toBe(201);
    expect(FAKE_DB.collection('episodic_events').docs[0].shared_id).toBe('team-x');
  });

  it('trusted caller may write for any user_id', async () => {
    const result = await storeEpisodicEvent(trusted, validEvent({ user_id: 'agent-b' }));
    expect(result.status).toBe(201);
    const doc = FAKE_DB.collection('episodic_events').docs[0];
    expect(doc.user_id).toBe('agent-b');
    expect(doc.shared_id).toBe('my-team');
  });

  it('missing required fields are rejected with 400', async () => {
    const result = await storeEpisodicEvent(untrusted, { session_id: 'sess-f28-1' });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      success: false,
      error: 'Missing required fields: user_id, event_type, content',
    });
  });

  it('inter-agent tagged events are published on the shared Redis channel', async () => {
    redisState.client = {
      publish: async (channel: string, message: string) => {
        redisState.publishes.push({ channel, message });
        return 1;
      },
    };

    const result = await storeEpisodicEvent(
      untrusted,
      validEvent({
        shared_id: 'my-team',
        metadata: { tags: ['inter-agent'] },
      }),
    );
    expect(result.status).toBe(201);
    expect(redisState.publishes).toHaveLength(1);
    expect(redisState.publishes[0].channel).toBe('katra:events:my-team');
    const payload = JSON.parse(redisState.publishes[0].message);
    expect(payload).toMatchObject({
      type: 'inter-agent-message',
      event_id: result.body.event_id,
      shared_id: 'my-team',
      from_user_id: 'agent-a',
      tags: ['inter-agent'],
    });
    expect(payload.content_preview).toContain('hello from the memory-routes service test');
  });
});

describe('debug endpoints — disabled response (module-load gate)', () => {
  const disabled = {
    success: false,
    error: 'Debug endpoints are disabled. Set KATRA_ENABLE_DEBUG_ENDPOINTS=true to enable.',
  };

  it('every debug service handler returns 403 with the disabled response', async () => {
    expect(await getDebugCounts()).toEqual({ status: 403, body: disabled });
    expect(await getDebugNodes()).toEqual({ status: 403, body: disabled });
    expect(await getDebugRelationships()).toEqual({ status: 403, body: disabled });
    expect(await runCompleteDemo({}, 'http://localhost/api/v1/memory/demo/complete')).toEqual({
      status: 403,
      body: disabled,
    });
    expect(await createTestSessionData({})).toEqual({ status: 403, body: disabled });
    expect(await repairUserIds({ target_user_id: 'agent-a' })).toEqual({
      status: 403,
      body: disabled,
    });
  });

  it('the thin route returns the disabled response for GET /debug/counts', async () => {
    const res = await app.request('http://localhost/api/v1/memory/debug/counts', {
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(disabled);
  });
});

describe('thin adapter — caller/body pass-through and { status, body } envelope', () => {
  it('route POST /episodic/events enforces caller identity for untrusted and own writes', async () => {
    const foreign = await postEventWithKey(AGENT_A_KEY, validEvent({ user_id: 'agent-b' }));
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).error).toContain("may not write events for user 'agent-b'");
    expect(FAKE_DB.collection('episodic_events').docs).toHaveLength(0);

    const own = await postEventWithKey(AGENT_A_KEY, validEvent({ user_id: 'agent-a' }));
    expect(own.status).toBe(201);
    const body = await own.json();
    expect(body.success).toBe(true);
    const doc = FAKE_DB.collection('episodic_events').docs[0];
    expect(doc.user_id).toBe('agent-a');
    expect(doc.shared_id).toBe('my-team');
    expect(doc.id).toBe(body.event_id);
  });

  it('GET /semantic/facts returns the service envelope and scopes untrusted callers to their own facts', async () => {
    FAKE_DB.collection('semantic_facts').docs.push(
      {
        id: 'fact-a',
        user_id: 'agent-a',
        content: 'agent-a fact',
        created_at: '2026-10-01T00:00:00.000Z',
        confidence: 0.9,
        domain: 'general',
      },
      {
        id: 'fact-b',
        user_id: 'agent-b',
        content: 'agent-b secret',
        created_at: '2026-10-02T00:00:00.000Z',
        confidence: 0.8,
        domain: 'general',
      },
    );

    const res = await app.request('http://localhost/api/v1/memory/semantic/facts', {
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.count).toBe(1);
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      id: 'fact-a',
      event_type: 'semantic_fact',
      content: 'agent-a fact',
      user_id: 'agent-a',
      session_id: '—',
      confidence: 0.9,
      domain: 'general',
    });
    expect(body.query).toEqual({ user_id: 'agent-a', limit: 50 });

    const serviceResult = await getSemanticFacts(untrusted, { limit: '5' });
    expect(serviceResult.status).toBe(200);
    expect(serviceResult.body.results).toHaveLength(1);
    expect(serviceResult.body.query).toEqual({ user_id: 'agent-a', limit: 5 });
  });

  it('body parse failures map to the original per-handler 500 response', async () => {
    const res = await app.request('http://localhost/api/v1/memory/working', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AGENT_A_KEY}`,
      },
      body: '{not json',
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      success: false,
      error: 'Failed to add item to working memory',
    });
  });

  it('DELETE /working/:session_id delegates to the service', async () => {
    const result = await clearWorkingMemory('sess-none');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      success: true,
      cleared_count: 0,
      message: 'Working memory cleared',
    });
  });
});
