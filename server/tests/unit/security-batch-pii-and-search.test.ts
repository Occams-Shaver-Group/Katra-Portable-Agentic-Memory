/**
 * Security regression tests — PII logging, scoped curator reads, escaped regex:
 *  - entity-resolver no longer logs entity text / user / session identifiers
 *  - llm-memory-curator recent session context is scoped by user_id
 *  - query-orchestration logs metadata only (no memory document content)
 *  - vector_search regex fallback escapes metacharacters
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  finds: [] as Array<{ collection: string; filter: any }>,
  db: null as any,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => state.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => state.db,
  close_connection: async () => {},
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => state.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => state.db,
  close_connection: async () => {},
}));

vi.mock('../../src/kernel/embedding/embedding-service.js', () => ({
  embeddingService: {
    isReady: false,
    encode: async () => null,
    embeddingDimension: 384,
    modelName: 'test',
    version: 1,
  },
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    isReady: false,
    encode: async () => null,
    embeddingDimension: 384,
    cosineSimilarity: () => 0,
    combinedScore: () => 0,
  },
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  LLMService: class {
    async generateResponse() {
      return '{}';
    }
    isServiceAvailable() {
      return false;
    }
  },
  llmService: {
    isServiceAvailable: () => false,
    generateResponse: async () => '{}',
  },
}));

vi.mock('../../src/services/memory/memory-manager.js', () => ({
  MemoryManager: {
    get_instance: () => ({
      upsert_node: async () => ({}),
      get_node: async () => null,
    }),
  },
}));

function makeChain(collection: string, filter: any) {
  state.finds.push({ collection, filter });
  const cursor: any = {
    sort: () => cursor,
    project: () => cursor,
    limit: () => cursor,
    toArray: async () => {
      if (filter?.$text) throw new Error('text index required');
      return [];
    },
  };
  return cursor;
}

function installDb() {
  state.db = {
    collection: (name: string) => ({
      findOne: async () => null,
      find: (filter: any) => makeChain(name, filter),
      aggregate: () => ({ toArray: async () => [] }),
      insertOne: async () => ({ acknowledged: true }),
      updateOne: async () => ({ acknowledged: true }),
    }),
  };
}

beforeEach(() => {
  state.finds = [];
  installDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('entity-resolver — PII redaction in logs', () => {
  it('does not log entity text, user id or session id', async () => {
    const { entityResolver } = await import('../../src/services/memory/entity-resolver.js');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await entityResolver.resolveEntity({
      userId: 'user-secret-123',
      sessionId: 'session-secret-456',
      entityText: 'John Smith Secret',
      entityType: 'person',
    });

    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).not.toContain('John Smith Secret');
    expect(logged).not.toContain('user-secret-123');
    expect(logged).not.toContain('session-secret-456');
  });
});

describe('llm-memory-curator — recent session context scoped by user', () => {
  it('queries episodic_events with session_id AND user_id', async () => {
    const { llmMemoryCurator } = await import('../../src/services/infrastructure/llm-memory-curator.js');
    await llmMemoryCurator.retrieveRelevantMemories(
      ['episodic', 'semantic'],
      'remember something',
      'sess-1',
      'user-a',
      false,
    );

    const recent = state.finds.find(
      (entry) => entry.collection === 'episodic_events' && entry.filter?.session_id === 'sess-1',
    );
    expect(recent).toBeDefined();
    expect(recent!.filter).toEqual({ session_id: 'sess-1', user_id: 'user-a' });
  });
});

describe('query-orchestration-service — logs metadata only', () => {
  it('never logs full memory documents on query execution', async () => {
    state.db = {
      collection: () => ({
        find: (filter: any) => {
          state.finds.push({ collection: 'episodic_events', filter });
          const cursor: any = {
            project: () => cursor,
            sort: () => cursor,
            limit: () => cursor,
            toArray: async () => [
              { _id: 'doc-1', user_id: 'alice', content: 'PII_SECRET_DOCUMENT' },
            ],
          };
          return cursor;
        },
      }),
    };
    const { queryOrchestrationService } = await import(
      '../../src/services/infrastructure/query-orchestration-service.js'
    );
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await queryOrchestrationService.executeCoordinatedQueries({
      id: 'plan-1',
      informationNeed: 'find secret',
      context: {},
      queries: [
        {
          id: 'q1',
          type: 'episodic',
          collection: 'episodic_events',
          query: { user_id: 'alice' },
          limit: 5,
          weight: 1,
        },
      ],
      priority: 1,
      estimatedCost: 1,
    });

    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).not.toContain('PII_SECRET_DOCUMENT');
    expect(logged).not.toContain('find secret');
  });
});

describe('vector_search — escaped regex fallback', () => {
  it('escapes metacharacters and preserves scope filter', async () => {
    state.finds = [];
    const { vectorSearch } = await import('../../src/services/memory/memory-search-service.js');
    const { runWithCaller } = await import('../../src/kernel/auth/caller-identity.js');

    await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      vectorSearch({ query: 'a.*b (c)', user_id: 'alice', limit: 5 }),
    );

    const semanticFinds = state.finds.filter((entry) => entry.collection === 'semantic_facts');
    expect(semanticFinds.length).toBeGreaterThanOrEqual(2);
    const fallback = semanticFinds[semanticFinds.length - 1].filter;
    expect(fallback.user_id).toBe('alice');
    const regex = fallback.content.$regex as RegExp;
    expect(regex).toBeInstanceOf(RegExp);
    expect(regex.source).toBe('a\\.\\*b|\\(c\\)');
    expect(regex.flags).toBe('i');
  });
});
