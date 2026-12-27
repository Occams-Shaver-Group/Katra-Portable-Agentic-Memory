/**
 * Security regression tests — memory-routes service batch:
 *  - searchEpisodicEvents caller scoping + bounded limit + empty-query guard
 *  - runCompleteDemo performs no outbound fetch from Host-derived requestUrl
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.KATRA_ENABLE_DEBUG_ENDPOINTS = 'true';
});

const state = vi.hoisted(() => ({
  findCalls: [] as Array<{ filter: any; limit?: number }>,
  findCallNo: 0,
}));

vi.mock('../../src/database/connection.js', () => {
  const collection = (name: string) => ({
    find: (filter: any) => {
      const entry: { filter: any; limit?: number } = { filter };
      state.findCalls.push(entry);
      const callNo = ++state.findCallNo;
      const cursor: any = {
        sort: () => cursor,
        limit: (n: number) => {
          entry.limit = n;
          return cursor;
        },
        toArray: async () => {
          if (name === 'episodic_events' && callNo <= 2 && filter?.$text) return [];
          if (name === 'episodic_events' && filter?.$or) {
            return [{ id: 'evt-1', event_type: 'user_message', content: { message: 'hi' }, timestamp: new Date() }];
          }
          return [];
        },
      };
      return cursor;
    },
    findOne: async () => null,
    insertOne: async () => ({ acknowledged: true }),
    updateOne: async () => ({ acknowledged: true }),
    deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
  });
  return {
    get_database: () => ({ collection }),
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
    get_session_memory: vi.fn(async () => []),
    delete: vi.fn(async () => true),
  },
}));

vi.mock('../../src/services/processing/learning-feedback-service.js', () => ({
  learning_feedback_service: {
    process_interaction_outcome: vi.fn(async () => ({
      learning_extracted: 0,
      quality_updates: 0,
      patterns_identified: 0,
      consolidation_triggered: false,
    })),
    get_learning_analytics: vi.fn(async () => ({})),
    consolidate_memories_from_patterns: vi.fn(async () => ({})),
  },
  AuthorizationError: class extends Error {},
}));

vi.mock('../../src/services/infrastructure/database-optimization-service.js', () => ({
  database_optimization_service: {
    get_performance_statistics: async () => ({}),
  },
}));

import {
  searchEpisodicEvents,
  runCompleteDemo,
} from '../../src/services/orchestration/memory-routes-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

beforeEach(() => {
  state.findCalls = [];
  state.findCallNo = 0;
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('searchEpisodicEvents — caller scoping and bounded limit', () => {
  it('ignores untrusted caller supplied user_id and caps the limit', async () => {
    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      searchEpisodicEvents({ user_id: 'bob', query: 'hello', limit: 100000 }),
    );

    expect(result.status).toBe(200);
    expect(state.findCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of state.findCalls) {
      expect(call.filter.user_id).toBe('alice');
      expect(JSON.stringify(call.filter)).not.toContain('bob');
      expect(call.limit).toBeLessThanOrEqual(100);
    }
  });

  it('rejects a whitespace-only query with 400 and performs no query', async () => {
    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      searchEpisodicEvents({ user_id: 'bob', query: '   ' }),
    );

    expect(result.status).toBe(400);
    expect(state.findCalls).toHaveLength(0);
  });
});

describe('runCompleteDemo — no Host-derived outbound fetch (SSRF)', () => {
  it('completes in-process without fetching attacker-controlled Host URL', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('SSRF fetch should not be called');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await runWithCaller({ user_id: 'alice', trusted: true, resolved: true }, () =>
      runCompleteDemo(
        { user_id: 'alice', session_id: 'sess-1', message: 'hello demo' },
        'http://169.254.169.254/latest/api/v1/memory/demo/complete',
      ),
    );

    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
