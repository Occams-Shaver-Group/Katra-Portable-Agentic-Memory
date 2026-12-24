/**
 * Security tests: knowledge-graph context scope enforcement (F0.2 / K13)
 *
 * Every read of memory_nodes / memory_edges from the synthesis service must
 * carry the caller's memory scope filter. An untrusted caller cannot read
 * another identity's graph data by supplying user_id in the request, and the
 * synthesis methods themselves reject an unscoped read (empty / non-string
 * user ids fall back to the default user scope).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  settingsDoc: null as Record<string, any> | null,
  nodeRows: [] as any[],
  edgeRows: [] as any[],
  nodeFindFilters: [] as any[],
  edgeFindFilters: [] as any[],
  edgeAggregateMatches: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => {
  const cursor = (rows: unknown[]) => {
    const c: any = {
      limit: () => c,
      sort: () => c,
      project: () => c,
      toArray: async () => rows,
    };
    return c;
  };
  return {
    get_database: () => ({
      collection: (name: string) => {
        if (name === 'system_settings') {
          return { findOne: async () => state.settingsDoc };
        }
        if (name === 'memory_nodes') {
          return {
            find: (filter: any) => {
              state.nodeFindFilters.push(filter);
              return cursor(state.nodeRows);
            },
          };
        }
        if (name === 'memory_edges') {
          return {
            find: (filter: any) => {
              state.edgeFindFilters.push(filter);
              return cursor(state.edgeRows);
            },
            aggregate: (pipeline: any[]) => {
              state.edgeAggregateMatches.push(pipeline?.[0]?.$match);
              return cursor(state.edgeRows);
            },
          };
        }
        return { find: () => cursor([]), findOne: async () => null };
      },
    }),
    is_database_connected: () => true,
    connect_to_mongodb: async () => null,
    close_connection: async () => {},
  };
});

import { Hono } from 'hono';
import { get_database } from '../../src/database/connection.js';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { create_knowledge_graph_routes } from '../../src/routes/graph-routes.js';
import { MemorySynthesisService } from '../../src/services/memory/memory-synthesis-service.js';
import { DEFAULT_USER_ID, invalidateScopeCache } from '../../src/services/memory/memory-scope-service.js';
import {
  ensureApiKeys,
  registerClientKeyIdentity,
  clearClientKeyIdentities,
  hashApiKey,
} from '../../src/utils/api-key-manager.js';

const AGENT_A_KEY = 'katra-agent-a-graph-context-key';
const LEGACY_MCP_KEY = 'katra-mcp-legacy-graph-context-key';
const ADMIN_KEY = 'katra-admin-graph-context-key';

const envNames = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS'];

const app = new Hono();
app.use('/api/*', createCallerAuthMiddleware());
app.route('/api/v1/memory/enhance', create_knowledge_graph_routes());

function resetCaptures() {
  state.nodeFindFilters = [];
  state.edgeFindFilters = [];
  state.edgeAggregateMatches = [];
}

describe('graph context — caller + scope enforcement', () => {
  beforeEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    registerClientKeyIdentity(hashApiKey(AGENT_A_KEY), 'agent-a');

    state.settingsDoc = null;
    state.nodeRows = [
      { _id: 'node_react', label: 'React', type: 'framework' },
      { _id: 'node_lib', label: 'Lib', type: 'concept' },
    ];
    state.edgeRows = [
      { source: 'node_react', target: 'node_lib', relationship: 'uses', weight: 0.9, confidence: 0.9 },
    ];
    resetCaptures();
    invalidateScopeCache();
  });

  afterEach(() => {
    clearClientKeyIdentities();
    for (const name of envNames) delete process.env[name];
    state.settingsDoc = null;
    invalidateScopeCache();
  });

  it('POST /context ignores a victim user_id for an untrusted caller and scopes node/edge reads to agent-a', async () => {
    const res = await app.request('http://localhost/api/v1/memory/enhance/context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AGENT_A_KEY}` },
      body: JSON.stringify({ query: 'Tell me about React', user_id: 'victim' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.has_context).toBe(true);

    expect(state.nodeFindFilters.length).toBeGreaterThanOrEqual(2); // fuzzy find + label lookup
    expect(state.edgeAggregateMatches.length).toBeGreaterThan(0);

    for (const filter of [...state.nodeFindFilters, ...state.edgeAggregateMatches]) {
      expect(filter.user_id).toBe('agent-a');
      expect(JSON.stringify(filter)).not.toContain('victim');
    }
  });

  it('POST /explore ignores a victim user_id for an untrusted caller and scopes BFS reads to agent-a', async () => {
    const res = await app.request('http://localhost/api/v1/memory/enhance/explore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AGENT_A_KEY}` },
      body: JSON.stringify({ query: 'Tell me about React', user_id: 'victim', depth: 1 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.total_edges).toBeGreaterThan(0);

    expect(state.edgeFindFilters.length).toBeGreaterThan(0);
    expect(state.nodeFindFilters.length).toBeGreaterThan(0);

    for (const filter of [...state.edgeFindFilters, ...state.nodeFindFilters]) {
      expect(filter.user_id).toBe('agent-a');
      expect(JSON.stringify(filter)).not.toContain('victim');
    }
  });

  it('getGraphContextAsString scopes every memory_nodes / memory_edges read to the supplied userId', async () => {
    const svc = new MemorySynthesisService(get_database() as any);
    const context = await svc.getGraphContextAsString(['react'], 'agent-a');

    expect(context).toContain('React');
    expect(state.nodeFindFilters.length).toBeGreaterThanOrEqual(2);
    expect(state.edgeAggregateMatches).toHaveLength(1);

    for (const filter of [...state.nodeFindFilters, ...state.edgeAggregateMatches]) {
      expect(filter).toBeDefined();
      expect(filter.user_id).toBe('agent-a');
      expect(JSON.stringify(filter)).not.toContain('victim');
    }
  });

  it('getDeepGraphContext scopes the BFS edge read and the node label lookup to the supplied userId', async () => {
    const svc = new MemorySynthesisService(get_database() as any);
    const result = await svc.getDeepGraphContext(['react'], 'agent-a', 2);

    expect(result.total_edges).toBeGreaterThan(0);
    expect(state.edgeFindFilters.length).toBeGreaterThan(0);
    expect(state.nodeFindFilters.length).toBeGreaterThan(0);

    for (const filter of [...state.edgeFindFilters, ...state.nodeFindFilters]) {
      expect(filter.user_id).toBe('agent-a');
    }
  });

  it('empty or non-string userId falls back to the default user scope (never unscoped)', async () => {
    const svc = new MemorySynthesisService(get_database() as any);

    await svc.getGraphContextAsString(['react'], '');
    for (const filter of [...state.nodeFindFilters, ...state.edgeAggregateMatches]) {
      expect(filter.user_id).toBe(DEFAULT_USER_ID);
    }

    resetCaptures();
    await svc.getDeepGraphContext(['react'], undefined as any, 1);
    for (const filter of [...state.edgeFindFilters, ...state.nodeFindFilters]) {
      expect(filter.user_id).toBe(DEFAULT_USER_ID);
    }
  });

  it('hybrid scope keeps the keyword $or and the scope $or separate via $and', async () => {
    state.settingsDoc = {
      key: 'memory_scope',
      mode: 'hybrid',
      shared_id: 'team-x',
      hybrid_visible_user_ids: [],
    };
    invalidateScopeCache();

    const svc = new MemorySynthesisService(get_database() as any);
    await svc.getGraphContextAsString(['react'], 'agent-a');

    // Fuzzy node find and edge aggregate match both start with a keyword $or;
    // the hybrid scope $or must be combined with $and, never overwrite it.
    const fuzzyFind = state.nodeFindFilters[0];
    expect(Array.isArray(fuzzyFind.$and)).toBe(true);
    expect(fuzzyFind.$and).toHaveLength(2);
    const fuzzyJson = JSON.stringify(fuzzyFind);
    expect(fuzzyJson).toContain('agent-a');
    expect(fuzzyJson).toContain('team-x');

    const edgeMatch = state.edgeAggregateMatches[0];
    expect(Array.isArray(edgeMatch.$and)).toBe(true);
    expect(edgeMatch.$and).toHaveLength(2);
  });

  it('trusted admin caller may target another user on /context', async () => {
    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    await ensureApiKeys();

    const res = await app.request('http://localhost/api/v1/memory/enhance/context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_KEY}` },
      body: JSON.stringify({ query: 'Tell me about React', user_id: 'victim' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    expect(state.nodeFindFilters.length).toBeGreaterThanOrEqual(2);
    for (const filter of [...state.nodeFindFilters, ...state.edgeAggregateMatches]) {
      expect(filter.user_id).toBe('victim');
    }
  });
});
