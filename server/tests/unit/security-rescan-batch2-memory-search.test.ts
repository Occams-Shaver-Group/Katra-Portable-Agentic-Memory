/**
 * Security regression: search queries are bounded before they become an
 * unanchored regex over 11 collections (FINDING e020d858).
 */
import { describe, it, expect, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connected: true,
  findCalls: [] as Array<{ collection: string; filter: any }>,
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  connect_to_mongodb: async () => null,
  is_database_connected: () => state.connected,
  get_database: () => ({
    collection: (name: string) => ({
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
    }),
  }),
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: state.connected }),
  close_connection: async () => {},
  get_client: () => null,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      findOne: async () => null,
      find: () => ({ sort() { return this; }, limit() { return this; }, toArray: async () => [] }),
    }),
  }),
  is_database_connected: () => true,
}));

vi.mock('../../src/kernel/embedding/embedding-service.js', () => ({
  embeddingService: { isReady: false, encode: async () => null, embeddingDimension: 384 },
}));

vi.mock('../../src/services/memory/vector-index-service.js', () => ({
  vectorIndexService: { search: async () => [] },
}));

import {
  MAX_SEARCH_QUERY_LENGTH,
  SearchMemoriesInput,
  VectorSearchInput,
  searchMemories,
  vectorSearch,
} from '../../src/services/memory/memory-search-service.js';

describe('memory search — query length bound', () => {
  it('rejects an overlong query at schema parse time', () => {
    const overlong = 'a'.repeat(MAX_SEARCH_QUERY_LENGTH + 1);
    expect(() => SearchMemoriesInput.parse({ query: overlong })).toThrow();
    expect(() => VectorSearchInput.parse({ query: overlong })).toThrow();
  });

  it('accepts a query at the limit and one under it', () => {
    expect(SearchMemoriesInput.parse({ query: 'a'.repeat(MAX_SEARCH_QUERY_LENGTH) }).query).toHaveLength(
      MAX_SEARCH_QUERY_LENGTH,
    );
    expect(VectorSearchInput.parse({ query: 'docker' }).query).toBe('docker');
  });

  it('rejects overlong queries before touching the database', async () => {
    state.findCalls = [];
    const overlong = 'x'.repeat(MAX_SEARCH_QUERY_LENGTH + 500);
    await expect(searchMemories({ query: overlong })).rejects.toThrow();
    await expect(vectorSearch({ query: overlong })).rejects.toThrow();
    expect(state.findCalls).toHaveLength(0);
  });
});
