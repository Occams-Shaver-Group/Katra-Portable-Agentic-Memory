/**
 * F2.10: ingestion-routes service tests.
 *
 * Covers:
 *  - source assertions: the route is a thin Hono adapter (no imports from
 *    services/processing, services/memory or database; no get_database /
 *    get_redis_client / .collection() that imports the orchestration service,
 *    keeps create_ingestion_routes, the ingest_general rate-limiter backstop,
 *    the 45-second timeout middleware and all 8 literal route registrations);
 *    the service imports the same pipeline/scope modules and never
 *    routes/mcp-server/composition;
 *  - behaviour through the thin adapter: POST /ingest pins an untrusted
 *    caller to their own user_id with default shared_id my-team, private
 *    opt-out, explicit shared_id honored, foreign user_id → 403; batch,
 *    validate, stats, health and session endpoints return the service's
 *    `{ status, body }` envelope; body parse failures map to the original
 *    per-handler 500 responses.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const state = vi.hoisted(() => ({
  extractions: [] as Array<Record<string, unknown>>,
  dispatches: [] as Array<Record<string, unknown>>,
  sessionIngests: [] as string[],
  sessionResets: 0,
}));

function fakeExtractionResult() {
  return {
    entities: [
      { id: 'e-1', name: 'Entity One', type: 'concept' },
      { id: 'e-2', name: 'Entity Two', type: 'concept' },
    ],
    relationships: [{ from: 'e-1', to: 'e-2', type: 'related_to' }],
    events: [{ id: 'ev-1', content: 'event one' }],
    semantic_facts: [
      { id: 'f-1', content: 'fact one' },
      { id: 'f-2', content: 'fact two' },
      { id: 'f-3', content: 'fact three' },
      { id: 'f-4', content: 'fact four' },
    ],
    processing_metadata: {
      input_length: 12,
      extraction_time: 2,
      llm_used: false,
      extraction_method: 'mock',
    },
  };
}

vi.mock('../../src/services/processing/extraction-service.js', () => ({
  extraction_service: {
    extractStructuredData: async (_text: string, context: Record<string, unknown>) => {
      state.extractions.push(context);
      return fakeExtractionResult();
    },
    validateExtraction: async () => ({ valid: true, errors: [], warnings: [] }),
  },
}));

vi.mock('../../src/services/processing/dispatch-service.js', () => ({
  dispatch_service: {
    dispatchToMemory: async (_result: unknown, context: Record<string, unknown>) => {
      state.dispatches.push(context);
      return {
        success: true,
        operations_completed: 3,
        operations_failed: 0,
        errors: [],
        warnings: [],
        results: {
          entities_stored: 2,
          relationships_stored: 1,
          events_stored: 1,
          semantic_facts_stored: 4,
        },
        processing_time: 3,
      };
    },
    getDispatchStats: async () => ({ total_operations: 42, success_rate: 0.99 }),
  },
}));

vi.mock('../../src/services/processing/session-ingestion-service.js', () => ({
  getSessionIngestionService: () => ({
    ingestNewSessions: async (userId: string) => {
      state.sessionIngests.push(userId);
      return { ingested: 2, skipped: 1, errors: [] };
    },
    getStatus: () => ({ ingested: 7, last_run: '2026-01-01T00:00:00.000Z' }),
    resetState: () => {
      state.sessionResets += 1;
    },
  }),
}));

import { Hono } from 'hono';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_ingestion_routes } from '../../src/routes/ingestion-routes.js';
import {
  getIngestionHealth,
  ingest,
} from '../../src/services/orchestration/ingestion-routes-service.js';
import { runWithCaller } from '../../src/utils/caller-identity.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const routesSource = readSource('src/routes/ingestion-routes.ts');
const serviceSource = readSource('src/services/orchestration/ingestion-routes-service.ts');

const AGENT_A_KEY = 'katra-agent-a-ingestion-service-test-key';
const LEGACY_MCP_KEY = 'katra-mcp-legacy-ingestion-service-key';
const ADMIN_KEY = 'katra-admin-ingestion-service-key';
const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/ingestion', create_ingestion_routes());

async function post(key: string | undefined, path: string, body: Record<string, unknown>) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers['Authorization'] = `Bearer ${key}`;
  return app.request(`http://localhost${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function get(key: string | undefined, path: string) {
  const headers: Record<string, string> = {};
  if (key) headers['Authorization'] = `Bearer ${key}`;
  return app.request(`http://localhost${path}`, { headers });
}

const ingestBody = (extra: Record<string, unknown> = {}) => ({
  input_text: 'a long enough input for the ingestion service test',
  session_id: 'sess-service-1',
  ...extra,
});

describe('source assertions — thin route adapter (F2.10)', () => {
  it('the route has no direct database or pipeline service imports', () => {
    expect(routesSource).not.toContain('get_database');
    expect(routesSource).not.toContain('get_redis_client');
    expect(routesSource).not.toMatch(/\.collection\(/);
    expect(routesSource).not.toMatch(/from\s+['"][^'"]*database\//);
    expect(routesSource).not.toMatch(/from\s+['"][^'"]*services\/(processing|memory)\//);
  });

  it('the route imports the service and keeps create_ingestion_routes', () => {
    expect(routesSource).toContain(
      "from '../services/orchestration/ingestion-routes-service.js'",
    );
    expect(routesSource).toContain('export const create_ingestion_routes');
  });

  it('the route keeps the ingest_general backstop, per-route rate limits and 45s timeout', () => {
    expect(routesSource).toContain(
      "router.use('*', create_rate_limiter({ keyPrefix: 'ingest_general', max: 120, windowMs: 60_000 }))",
    );
    expect(routesSource).toContain("keyPrefix: 'ingest', max: 10, windowMs: 60_000");
    expect(routesSource).toContain("keyPrefix: 'ingest_batch', max: 5, windowMs: 60_000");
    expect(routesSource).toContain("keyPrefix: 'ingest_validate', max: 20, windowMs: 60_000");
    expect(routesSource).toContain("keyPrefix: 'ingest_sessions', max: 20, windowMs: 60_000");
    expect(routesSource).toContain("keyPrefix: 'ingest_sessions_reset', max: 20, windowMs: 60_000");
    expect(routesSource).toContain('}, 45000); // 45 seconds for ingestion operations');
    expect(routesSource).toContain('Ingestion took longer than 45 seconds to complete');
    expect(routesSource).toContain('timeout: 45000');
  });

  it('the route keeps all 8 literal route registrations', () => {
    const registrations = routesSource.match(/\brouter\.(get|post|delete|put)\(/g) ?? [];
    expect(registrations).toHaveLength(8);
    expect(routesSource).toContain("router.post('/ingest'");
    expect(routesSource).toContain("router.post('/ingest/batch'");
    expect(routesSource).toContain("router.post('/validate'");
    expect(routesSource).toContain("router.get('/stats'");
    expect(routesSource).toContain("router.get('/health'");
    expect(routesSource).toContain("router.post('/sessions/ingest'");
    expect(routesSource).toContain("router.get('/sessions/status'");
    expect(routesSource).toContain("router.post('/sessions/reset'");
  });

  it('the service imports the pipeline/scope modules and never routes/mcp/composition', () => {
    expect(serviceSource).toContain("from '../processing/extraction-service.js'");
    expect(serviceSource).toContain("from '../processing/dispatch-service.js'");
    expect(serviceSource).toContain("from '../processing/session-ingestion-service.js'");
    expect(serviceSource).toContain("from '../../database/tenant-context.js'");
    expect(serviceSource).toContain("from '../memory/write-scope-policy.js'");
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);
  });
});

describe('POST /ingest — caller pinning and write scope', () => {
  beforeEach(() => {
    state.extractions = [];
    state.dispatches = [];
    state.sessionIngests = [];
    state.sessionResets = 0;
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
  });

  afterEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  it('untrusted caller omitting user_id is pinned to their own identity with shared_id my-team', async () => {
    const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', ingestBody());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.ingestion_id).toBe('string');
    expect(body.processing_summary.input_length).toBe(ingestBody().input_text.length);
    expect(body.extraction_results).toEqual({
      entities_extracted: 2,
      relationships_extracted: 1,
      events_extracted: 1,
      semantic_facts_extracted: 4,
    });
    expect(body.dispatch_results).toEqual({
      entities_stored: 2,
      relationships_stored: 1,
      events_stored: 1,
      semantic_facts_stored: 4,
      operations_completed: 3,
      operations_failed: 0,
    });

    expect(state.extractions).toHaveLength(1);
    expect(state.extractions[0].user_id).toBe('agent-a');
    expect(state.extractions[0].shared_id).toBe('my-team');
    expect(state.dispatches).toHaveLength(1);
    expect(state.dispatches[0].user_id).toBe('agent-a');
    expect(state.dispatches[0].shared_id).toBe('my-team');
  });

  it('untrusted caller naming a foreign user_id is rejected with 403 and nothing runs', async () => {
    const res = await post(
      AGENT_A_KEY,
      '/api/v1/ingestion/ingest',
      ingestBody({ user_id: 'victim' }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      success: false,
      error: "Forbidden: caller 'agent-a' may not ingest for user 'victim'",
    });
    expect(state.extractions).toHaveLength(0);
    expect(state.dispatches).toHaveLength(0);
  });

  it('private: true opts out of the shared scope while keeping the caller identity', async () => {
    const res = await post(
      AGENT_A_KEY,
      '/api/v1/ingestion/ingest',
      ingestBody({ private: true }),
    );
    expect(res.status).toBe(200);
    expect(state.extractions[0].user_id).toBe('agent-a');
    expect(state.extractions[0].shared_id).toBeUndefined();
    expect(state.dispatches[0].shared_id).toBeUndefined();
  });

  it('an untrusted caller cannot choose another shared scope', async () => {
    const res = await post(
      AGENT_A_KEY,
      '/api/v1/ingestion/ingest',
      ingestBody({ shared_id: 'team-x' }),
    );
    expect(res.status).toBe(200);
    expect(state.extractions[0].shared_id).toBe('my-team');
    expect(state.dispatches[0].shared_id).toBe('my-team');
  });

  it('a trusted caller (admin key) may choose an explicit shared_id', async () => {
    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    await ensureApiKeys();

    const res = await post(
      ADMIN_KEY,
      '/api/v1/ingestion/ingest',
      ingestBody({ shared_id: 'team-x' }),
    );
    expect(res.status).toBe(200);
    expect(state.extractions[0].shared_id).toBe('team-x');
    expect(state.dispatches[0].shared_id).toBe('team-x');
  });

  it('trusted caller (admin key) may name another user_id', async () => {
    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    await ensureApiKeys();

    const res = await post(
      ADMIN_KEY,
      '/api/v1/ingestion/ingest',
      ingestBody({ user_id: 'agent-b' }),
    );
    expect(res.status).toBe(200);
    expect(state.extractions[0].user_id).toBe('agent-b');
    expect(state.dispatches[0].user_id).toBe('agent-b');
  });

  it('missing input_text or session_id is rejected with 400', async () => {
    const missingText = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', {
      session_id: 'sess-service-1',
    });
    expect(missingText.status).toBe(400);
    expect((await missingText.json()).error).toBe(
      'input_text is required and must be a string',
    );

    const missingSession = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', {
      input_text: 'text only',
    });
    expect(missingSession.status).toBe(400);
    expect((await missingSession.json()).error).toBe(
      'session_id is required and must be a string',
    );
    expect(state.extractions).toHaveLength(0);
  });
});

describe('thin adapter — remaining endpoints', () => {
  beforeEach(() => {
    state.extractions = [];
    state.dispatches = [];
    state.sessionIngests = [];
    state.sessionResets = 0;
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
  });

  afterEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  it('GET /health returns the healthy pipeline shape', async () => {
    const res = await get(AGENT_A_KEY, '/api/v1/ingestion/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      pipeline_status: 'healthy',
      components: {
        extraction_service: 'operational',
        dispatch_service: 'operational',
        validation_service: 'operational',
      },
      version: '3.0',
    });
    expect(typeof body.last_check).toBe('string');
    expect(Number.isNaN(Date.parse(body.last_check))).toBe(false);
  });

  it('GET /stats spreads dispatch stats and pipeline features', async () => {
    const res = await get(AGENT_A_KEY, '/api/v1/ingestion/stats');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.statistics).toMatchObject({
      total_operations: 42,
      success_rate: 0.99,
      ingestion_pipeline_version: '3.0',
    });
    expect(body.statistics.features).toContain('llm_extraction');
  });

  it('POST /validate returns the extraction preview and validation result', async () => {
    const res = await post(AGENT_A_KEY, '/api/v1/ingestion/validate', {
      input_text: 'validate this input',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      success: true,
      extraction_preview: {
        entities_count: 2,
        relationships_count: 1,
        events_count: 1,
        semantic_facts_count: 4,
        extraction_method: 'mock',
        processing_time: 2,
      },
      validation: { valid: true, errors: [], warnings: [] },
      sample_data: {
        entities: fakeExtractionResult().entities.slice(0, 3),
        relationships: fakeExtractionResult().relationships.slice(0, 3),
        events: fakeExtractionResult().events.slice(0, 2),
        semantic_facts: fakeExtractionResult().semantic_facts.slice(0, 3),
      },
    });
    expect(state.dispatches).toHaveLength(0);
  });

  it('POST /ingest/batch reports per-item results and enforces caller pinning', async () => {
    const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest/batch', {
      inputs: [
        { input_text: 'first batch input', session_id: 'sess-b-1' },
        { input_text: 'foreign batch input', session_id: 'sess-b-2', user_id: 'victim' },
      ],
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.summary).toMatchObject({ total_items: 2, successful_items: 1, failed_items: 1 });
    expect(body.results[0].success).toBe(true);
    expect(body.results[0].items_stored).toBe(8);
    expect(body.results[1]).toMatchObject({
      index: 1,
      success: false,
      error: "Forbidden: caller 'agent-a' may not ingest for user 'victim'",
    });
    expect(state.extractions).toHaveLength(1);
    expect(state.extractions[0].user_id).toBe('agent-a');
    expect(state.extractions[0].shared_id).toBe('my-team');
  });

  it('POST /sessions/ingest attributes to the caller and rejects foreign user_id', async () => {
    const own = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/ingest', {});
    expect(own.status).toBe(200);
    const ownBody = await own.json();
    expect(ownBody).toMatchObject({
      success: true,
      result: { ingested: 2, skipped: 1, errors: [] },
    });
    expect(typeof ownBody.timestamp).toBe('string');
    expect(state.sessionIngests).toEqual(['agent-a']);

    const foreign = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/ingest', {
      user_id: 'victim',
    });
    expect(foreign.status).toBe(403);
    expect((await foreign.json()).success).toBe(false);
    expect(state.sessionIngests).toEqual(['agent-a']);
  });

  it('POST /sessions/ingest treats a non-JSON body as an empty object', async () => {
    const res = await app.request('http://localhost/api/v1/ingestion/sessions/ingest', {
      method: 'POST',
      headers: { Authorization: `Bearer ${AGENT_A_KEY}` },
      body: 'not json',
    });
    expect(res.status).toBe(200);
    expect(state.sessionIngests).toEqual(['agent-a']);
  });

  it('GET /sessions/status delegates; POST /sessions/reset requires an admin/trusted caller', async () => {
    const status = await get(AGENT_A_KEY, '/api/v1/ingestion/sessions/status');
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      success: true,
      status: { ingested: 7, last_run: '2026-01-01T00:00:00.000Z' },
    });

    const denied = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/reset', {});
    expect(denied.status).toBe(403);
    expect((await denied.json()).success).toBe(false);
    expect(state.sessionResets).toBe(0);

    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    await ensureApiKeys();

    const reset = await post(ADMIN_KEY, '/api/v1/ingestion/sessions/reset', {});
    expect(reset.status).toBe(200);
    expect(await reset.json()).toEqual({ success: true, message: 'Ingestion state reset' });
    expect(state.sessionResets).toBe(1);
  });

  it('body parse failures map to the original per-handler 500 responses', async () => {
    const rawPost = (path: string) =>
      app.request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${AGENT_A_KEY}`,
        },
        body: '{not json',
      });

    const ingestRes = await rawPost('/api/v1/ingestion/ingest');
    expect(ingestRes.status).toBe(500);
    const ingestBodyJson = await ingestRes.json();
    expect(ingestBodyJson.success).toBe(false);
    expect(ingestBodyJson.error).toBe('Internal server error during ingestion');
    expect(typeof ingestBodyJson.details).toBe('string');

    const batchRes = await rawPost('/api/v1/ingestion/ingest/batch');
    expect(batchRes.status).toBe(500);
    expect(await batchRes.json()).toMatchObject({
      success: false,
      error: 'Internal server error during batch ingestion',
    });

    const validateRes = await rawPost('/api/v1/ingestion/validate');
    expect(validateRes.status).toBe(500);
    expect(await validateRes.json()).toMatchObject({
      success: false,
      error: 'Internal server error during validation',
    });

    expect(state.extractions).toHaveLength(0);
    expect(state.dispatches).toHaveLength(0);
  });
});

describe('service functions — direct { status, body } envelope', () => {
  it('ingest resolves write scope from the caller identity', async () => {
    state.extractions = [];
    state.dispatches = [];
    const result = await runWithCaller({ user_id: 'agent-a', trusted: false }, () =>
      ingest(ingestBody()),
    );
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(state.extractions[0].user_id).toBe('agent-a');
    expect(state.extractions[0].shared_id).toBe('my-team');
  });

  it('getIngestionHealth returns the healthy envelope', async () => {
    const result = await getIngestionHealth();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      success: true,
      pipeline_status: 'healthy',
      version: '3.0',
    });
  });
});
