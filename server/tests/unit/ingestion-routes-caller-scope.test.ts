/**
 * Unit tests: REST ingestion routes — caller attribution + write scope (F0.3)
 *
 * The ingestion pipeline (extraction, dispatch, session ingestion) is mocked
 * so we assert what the routes hand downstream without needing a live MongoDB
 * or LLM. Untrusted callers are pinned to their own user_id and may not name
 * another user; trusted callers (admin key) may name one. Every write resolves
 * its scope via resolveWriteScope (default shared_id 'my-team', private opts
 * out, explicit shared_id honored).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  extractions: [] as Array<Record<string, unknown>>,
  dispatches: [] as Array<Record<string, unknown>>,
  sessionIngests: [] as string[],
}));

function fakeExtractionResult() {
  return {
    entities: [],
    relationships: [],
    events: [],
    semantic_facts: [],
    processing_metadata: {
      input_length: 10,
      extraction_time: 1,
      llm_used: false,
      extraction_method: 'mock',
    },
  };
}

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      insertOne: async () => ({ acknowledged: true, insertedId: 'test-inserted-id' }),
      updateOne: async () => ({ acknowledged: true }),
      findOne: async () => null,
      deleteMany: async () => ({ deletedCount: 0 }),
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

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
        operations_completed: 0,
        operations_failed: 0,
        errors: [],
        warnings: [],
        results: {
          entities_stored: 0,
          relationships_stored: 0,
          events_stored: 0,
          semantic_facts_stored: 0,
        },
        processing_time: 1,
      };
    },
  },
}));

vi.mock('../../src/services/processing/session-ingestion-service.js', () => ({
  getSessionIngestionService: () => ({
    ingestNewSessions: async (userId: string) => {
      state.sessionIngests.push(userId);
      return { ingested: 0, skipped: 0, errors: [] };
    },
    getStatus: () => ({ ingested: 0 }),
    resetState: () => {},
  }),
}));

import { Hono } from 'hono';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_ingestion_routes } from '../../src/routes/ingestion-routes.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const AGENT_A_KEY = 'katra-agent-a-ingestion-test-key';
const LEGACY_MCP_KEY = 'katra-mcp-legacy-ingestion-test-key';
const ADMIN_KEY = 'katra-admin-ingestion-test-key';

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

const ingestBody = (extra: Record<string, unknown> = {}) => ({
  input_text: 'a long enough input for the ingestion route test',
  session_id: 'sess-ingest-1',
  ...extra,
});

describe('REST ingestion routes — caller attribution + write scope (F0.3)', () => {
  beforeEach(() => {
    state.extractions = [];
    state.dispatches = [];
    state.sessionIngests = [];
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');
  });

  afterEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
  });

  describe('POST /api/v1/ingestion/ingest', () => {
    it('untrusted caller omitting user_id is attributed to their own identity with default shared scope', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', ingestBody());
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);

      expect(state.extractions).toHaveLength(1);
      expect(state.extractions[0].user_id).toBe('agent-a');
      expect(state.extractions[0].shared_id).toBe('my-team');

      expect(state.dispatches).toHaveLength(1);
      expect(state.dispatches[0].user_id).toBe('agent-a');
      expect(state.dispatches[0].shared_id).toBe('my-team');
    });

    it('untrusted caller naming another user_id is rejected with 403 and nothing is extracted or dispatched', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', ingestBody({ user_id: 'victim' }));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toContain("Forbidden: caller 'agent-a' may not ingest for user 'victim'");
      expect(state.extractions).toHaveLength(0);
      expect(state.dispatches).toHaveLength(0);
    });

    it('trusted caller (admin key) may name another user_id and it is dispatched under that user', async () => {
      process.env.MCP_API_KEY = LEGACY_MCP_KEY;
      process.env.KATRA_API_KEY = ADMIN_KEY;
      await ensureApiKeys();

      const res = await post(ADMIN_KEY, '/api/v1/ingestion/ingest', ingestBody({ user_id: 'agent-b' }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);

      expect(state.extractions).toHaveLength(1);
      expect(state.extractions[0].user_id).toBe('agent-b');
      expect(state.extractions[0].shared_id).toBe('my-team');

      expect(state.dispatches).toHaveLength(1);
      expect(state.dispatches[0].user_id).toBe('agent-b');
    });

    it('an untrusted caller-supplied shared_id is ignored in favor of the default scope', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', ingestBody({ shared_id: 'team-x' }));
      expect(res.status).toBe(200);

      expect(state.extractions).toHaveLength(1);
      expect(state.extractions[0].user_id).toBe('agent-a');
      expect(state.extractions[0].shared_id).toBe('my-team');
      expect(state.dispatches[0].shared_id).toBe('my-team');
    });

    it('private: true yields no shared_id on the extraction context', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest', ingestBody({ private: true }));
      expect(res.status).toBe(200);

      expect(state.extractions).toHaveLength(1);
      expect(state.extractions[0].user_id).toBe('agent-a');
      expect(state.extractions[0].shared_id).toBeUndefined();
      expect(state.dispatches[0].shared_id).toBeUndefined();
    });
  });

  describe('POST /api/v1/ingestion/ingest/batch', () => {
    it('untrusted item naming another user_id fails per-item with no dispatch, while own/omitted items resolve to the caller', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest/batch', {
        inputs: [
          { input_text: 'first input for batch test', session_id: 'sess-b-1', user_id: 'victim' },
          { input_text: 'second input for batch test', session_id: 'sess-b-2' },
          { input_text: 'third input for batch test', session_id: 'sess-b-3', user_id: 'agent-a' },
        ],
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.summary.total_items).toBe(3);
      expect(body.summary.failed_items).toBe(1);
      expect(body.summary.successful_items).toBe(2);

      expect(body.results[0].index).toBe(0);
      expect(body.results[0].success).toBe(false);
      expect(body.results[0].error).toContain("Forbidden: caller 'agent-a' may not ingest for user 'victim'");

      expect(body.results[1].success).toBe(true);
      expect(body.results[2].success).toBe(true);

      // Only the two allowed items reached extraction/dispatch, both pinned
      // to agent-a with the default shared scope.
      expect(state.extractions).toHaveLength(2);
      expect(state.extractions.map((c) => c.user_id)).toEqual(['agent-a', 'agent-a']);
      expect(state.extractions.map((c) => c.shared_id)).toEqual(['my-team', 'my-team']);
      expect(state.dispatches).toHaveLength(2);
      expect(state.dispatches.map((c) => c.user_id)).toEqual(['agent-a', 'agent-a']);
      expect(state.dispatches.map((c) => c.shared_id)).toEqual(['my-team', 'my-team']);
    });

    it('batch items ignore untrusted shared_id and honor private per item', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/ingest/batch', {
        inputs: [
          { input_text: 'batch explicit shared', session_id: 'sess-b-4', shared_id: 'team-x' },
          { input_text: 'batch private item', session_id: 'sess-b-5', private: true },
        ],
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary.successful_items).toBe(2);

      expect(state.extractions).toHaveLength(2);
      expect(state.extractions[0].shared_id).toBe('my-team');
      expect(state.extractions[1].shared_id).toBeUndefined();
      expect(state.extractions[1].user_id).toBe('agent-a');
    });
  });

  describe('POST /api/v1/ingestion/sessions/ingest', () => {
    it('untrusted caller naming another user_id is rejected with 403 and session ingestion is not invoked', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/ingest', { user_id: 'victim' });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toContain("Forbidden: caller 'agent-a' may not ingest for user 'victim'");
      expect(state.sessionIngests).toHaveLength(0);
    });

    it('untrusted caller ingesting their own sessions is attributed to their own user_id', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/ingest', {});
      expect(res.status).toBe(200);
      expect(state.sessionIngests).toEqual(['agent-a']);
    });

    it('untrusted caller naming their own user_id is accepted', async () => {
      const res = await post(AGENT_A_KEY, '/api/v1/ingestion/sessions/ingest', { user_id: 'agent-a' });
      expect(res.status).toBe(200);
      expect(state.sessionIngests).toEqual(['agent-a']);
    });

    it('trusted caller (admin key) may ingest sessions for another user_id', async () => {
      process.env.MCP_API_KEY = LEGACY_MCP_KEY;
      process.env.KATRA_API_KEY = ADMIN_KEY;
      await ensureApiKeys();

      const res = await post(ADMIN_KEY, '/api/v1/ingestion/sessions/ingest', { user_id: 'agent-b' });
      expect(res.status).toBe(200);
      expect(state.sessionIngests).toEqual(['agent-b']);
    });
  });
});
