/**
 * Security regression:
 *  - synthesizeMemoryContext pins untrusted callers via resolveUserId and
 *    scopes both episodic/semantic reads with buildScopeFilter, and reads
 *    working memory for the resolved identity (FINDING 739c2b0c).
 *  - debug endpoints require a trusted caller even when the debug flag is on
 *    (FINDING 8bbd7d65).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.KATRA_ENABLE_DEBUG_ENDPOINTS = 'true';
});

const state = vi.hoisted(() => ({
  findCalls: [] as Array<{ collection: string; filter: any }>,
  collectionCalls: 0,
  workingMemoryCalls: [] as any[][],
}));

vi.mock('../../src/database/connection.js', () => {
  const collection = (name: string) => ({
    find: (filter: any) => {
      state.findCalls.push({ collection: name, filter });
      const cursor: any = {
        sort: () => cursor,
        limit: () => cursor,
        toArray: async () => [],
      };
      return cursor;
    },
    findOne: async () => null,
    countDocuments: async () => 0,
    aggregate: () => ({ toArray: async () => [] }),
    insertOne: async () => ({ acknowledged: true }),
    updateOne: async () => ({ acknowledged: true }),
    deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
  });
  return {
    get_database: () => ({
      collection: (name: string) => {
        state.collectionCalls += 1;
        return collection(name);
      },
    }),
    is_database_connected: () => true,
    connect_to_mongodb: async () => null,
    close_connection: async () => {},
  };
});

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
}));

vi.mock('../../src/services/memory/working-memory-service.js', () => ({
  working_memory_service: {
    store: vi.fn(async () => 'wm-1'),
    get_session_memory: vi.fn(async (...args: any[]) => {
      state.workingMemoryCalls.push(args);
      return [];
    }),
    delete: vi.fn(async () => true),
  },
}));

vi.mock('../../src/services/processing/learning-feedback-service.js', () => ({
  learning_feedback_service: {
    process_interaction_outcome: vi.fn(async () => ({})),
    get_learning_analytics: vi.fn(async () => ({})),
    consolidate_memories_from_patterns: vi.fn(async () => ({})),
  },
  AuthorizationError: class extends Error {},
}));

vi.mock('../../src/services/infrastructure/database-optimization-service.js', () => ({
  database_optimization_service: { get_performance_statistics: async () => ({}) },
}));

import {
  getDebugCounts,
  getDebugNodes,
  getDebugRelationships,
  synthesizeMemoryContext,
} from '../../src/services/orchestration/memory-routes-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const ALICE = { user_id: 'alice', trusted: false, resolved: true };
const OPERATOR = { user_id: 'operator', trusted: true, resolved: true };

beforeEach(() => {
  state.findCalls = [];
  state.collectionCalls = 0;
  state.workingMemoryCalls = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('synthesizeMemoryContext — caller pinning and scope filter', () => {
  it('ignores an untrusted body.user_id and reads only the caller scope', async () => {
    const result = await runWithCaller(ALICE, () =>
      synthesizeMemoryContext({ user_id: 'bob', session_id: 'sess-1', query: 'hello' }),
    );

    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(state.findCalls.length).toBeGreaterThanOrEqual(2);

    const episodic = state.findCalls.find((c) => c.collection === 'episodic_events');
    const semantic = state.findCalls.find((c) => c.collection === 'semantic_facts');
    expect(episodic).toBeDefined();
    expect(semantic).toBeDefined();
    for (const call of [episodic!, semantic!]) {
      expect(call.filter).toEqual({ user_id: 'alice' });
      expect(JSON.stringify(call.filter)).not.toContain('bob');
    }
    expect(state.workingMemoryCalls).toHaveLength(1);
    expect(state.workingMemoryCalls[0][0]).toBe('alice');
    expect(state.workingMemoryCalls[0][1]).toBe('sess-1');
    expect(JSON.stringify(result.body)).not.toContain('bob');
  });

  it('lets a trusted caller target another identity and scopes to that identity', async () => {
    const result = await runWithCaller(OPERATOR, () =>
      synthesizeMemoryContext({ user_id: 'bob', session_id: 'sess-2', query: 'hello' }),
    );
    expect(result.status).toBe(200);
    const filters = state.findCalls.map((c) => c.filter);
    expect(filters).toContainEqual({ user_id: 'bob' });
    expect(state.workingMemoryCalls[0][0]).toBe('bob');
  });
});

describe('debug endpoints — trusted caller gate', () => {
  it('refuses untrusted callers without touching the database', async () => {
    const counts = await runWithCaller(ALICE, () => getDebugCounts());
    const nodes = await runWithCaller(ALICE, () => getDebugNodes());
    const rels = await runWithCaller(ALICE, () => getDebugRelationships());

    for (const result of [counts, nodes, rels]) {
      expect(result.status).toBe(403);
      expect(result.body.success).toBe(false);
      expect(result.body.error).toMatch(/Forbidden/);
      expect(JSON.stringify(result.body)).not.toContain('analysis');
    }
    expect(state.collectionCalls).toBe(0);
  });

  it('allows a trusted caller when the debug flag is enabled', async () => {
    const counts = await runWithCaller(OPERATOR, () => getDebugCounts());
    const nodes = await runWithCaller(OPERATOR, () => getDebugNodes());
    const rels = await runWithCaller(OPERATOR, () => getDebugRelationships());
    expect(counts.status).toBe(200);
    expect(nodes.status).toBe(200);
    expect(rels.status).toBe(200);
    expect(counts.body.success).toBe(true);
  });
});
