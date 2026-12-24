/**
 * Unit tests: Memory Access — memory search service (F2.1).
 *
 * Covers the MCP `search_memories` / `vector_search` handlers moved out of
 * mcp-server.ts into services/memory/memory-search-service.ts:
 *  - buildSemanticVectorFilter / buildScopedTextQueries scope preservation
 *    (cross-identity leak regression pins, now anchored on the service);
 *  - the input schemas keep the exact tool shapes and defaults;
 *  - the database-not-connected early return works without a live MongoDB;
 *  - the thin MCP layer delegates to the service (compat re-exports are the
 *    same function identities, and the dispatch table calls the service).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const state = vi.hoisted(() => ({
  connected: false,
  getDatabase: vi.fn(() => {
    throw new Error('get_database must not be called while disconnected');
  }),
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  connect_to_mongodb: async () => null,
  is_database_connected: () => state.connected,
  get_database: state.getDatabase,
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: state.connected }),
  close_connection: async () => {},
  get_client: () => null,
}));

import {
  searchMemories,
  vectorSearch,
  buildSemanticVectorFilter,
  buildScopedTextQueries,
  SearchMemoriesInput,
  VectorSearchInput,
} from '../../src/services/memory/memory-search-service.js';
import * as mcpServer from '../../src/mcp-server.js';
import { resolveUserId as kernelResolveUserId } from '../../src/kernel/auth/caller-identity.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/memory/memory-search-service.ts'),
  'utf8',
);

describe('buildSemanticVectorFilter — scope preserved on the vector pass', () => {
  it('carries the caller scope filter alongside the embedding requirement', () => {
    const base = { user_id: 'agent-a' };
    const f = buildSemanticVectorFilter(base, false);
    expect(f).toEqual({
      user_id: 'agent-a',
      embedding: { $exists: true },
      status: { $ne: 'retracted' },
    });
  });

  it('hybrid scope ($or) survives into the vector filter', () => {
    const base = {
      $or: [{ user_id: 'agent-b' }, { shared_id: 'my-team' }],
    };
    const f = buildSemanticVectorFilter(base, true);
    expect(f.$or).toEqual(base.$or);
    expect(f.embedding).toEqual({ $exists: true });
    expect(f.status).toBeUndefined(); // include_retracted
  });

  it('never drops the embedding requirement and never mutates the base filter', () => {
    const base = { user_id: 'agent-a' };
    const f = buildSemanticVectorFilter(base, false);
    expect(f.embedding).toEqual({ $exists: true });
    expect(base).toEqual({ user_id: 'agent-a' });
  });
});

describe('buildScopedTextQueries — keyword-pass scope preservation', () => {
  const contentConditions = [{ content: { $regex: /leak/ } }];

  it('hybrid scope $or is nested under $and, never overwritten', () => {
    const colFilter = {
      $or: [{ user_id: 'agent-b' }, { shared_id: 'my-team' }],
    };
    const { regexQuery, textQuery } = buildScopedTextQueries(colFilter, contentConditions, 'leak');
    // The scope $or must survive UNCHANGED inside the $and array.
    expect(regexQuery.$and[0]).toEqual(colFilter);
    expect(regexQuery.$and[1].$or).toEqual(contentConditions);
    expect(textQuery.$and[0]).toEqual(colFilter);
    expect(textQuery.$and[1].$text).toEqual({ $search: 'leak' });
  });

  it('personal-mode filter (plain user_id + retracted exclusion) survives in both shapes', () => {
    const colFilter = { user_id: 'agent-a', status: { $ne: 'retracted' } };
    const { regexQuery, textQuery } = buildScopedTextQueries(colFilter, contentConditions, 'leak');
    expect(regexQuery.$and[0]).toEqual(colFilter);
    expect(textQuery.$and[0]).toEqual(colFilter);
  });

  it('keeps the scope filter when there are no content conditions', () => {
    const colFilter = { user_id: 'agent-a' };
    const { regexQuery } = buildScopedTextQueries(colFilter, [], 'leak');
    expect(regexQuery.$and[0]).toEqual(colFilter);
    expect(regexQuery.$and[1]).toEqual({ $or: [] });
  });
});

describe('search/vector input schemas', () => {
  it('SearchMemoriesInput defaults limit and include_retracted', () => {
    expect(SearchMemoriesInput.parse({ query: 'docker' })).toEqual({
      query: 'docker',
      limit: 10,
      include_retracted: false,
    });
  });

  it('VectorSearchInput defaults limit and include_retracted and caps limit at 20', () => {
    expect(VectorSearchInput.parse({ query: 'docker' })).toEqual({
      query: 'docker',
      limit: 10,
      include_retracted: false,
    });
    expect(() => VectorSearchInput.parse({ query: 'docker', limit: 21 })).toThrow();
    expect(SearchMemoriesInput.parse({ query: 'docker', limit: 50 }).limit).toBe(50);
  });

  it('rejects an empty query', () => {
    expect(() => SearchMemoriesInput.parse({ query: '' })).toThrow();
    expect(() => VectorSearchInput.parse({ query: '' })).toThrow();
  });
});

describe('database-not-connected path', () => {
  beforeEach(() => {
    state.connected = false;
    state.getDatabase.mockClear();
  });

  it('searchMemories returns the warning text content without touching the database', async () => {
    const result = await searchMemories({ query: 'anything' });
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB is not connected.' }]);
    expect(state.getDatabase).not.toHaveBeenCalled();
  });

  it('vectorSearch returns the warning text content without touching the database', async () => {
    const result = await vectorSearch({ query: 'anything' });
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB is not connected.' }]);
    expect(state.getDatabase).not.toHaveBeenCalled();
  });

  it('validates args before checking the database', async () => {
    await expect(searchMemories({ query: '' })).rejects.toThrow();
    await expect(vectorSearch({ query: '' })).rejects.toThrow();
  });
});

describe('thin MCP layer delegates to the Memory Access service', () => {
  it('mcp-server re-exports the same helper function identities', () => {
    expect(mcpServer.buildSemanticVectorFilter).toBe(buildSemanticVectorFilter);
    expect(mcpServer.buildScopedTextQueries).toBe(buildScopedTextQueries);
  });

  it('mcp-server re-exports resolveUserId from the kernel', () => {
    expect(mcpServer.resolveUserId).toBe(kernelResolveUserId);
  });

  it('mcp-server compat handler aliases are the service functions', () => {
    expect((mcpServer as any).handleSearchMemories).toBe(searchMemories);
    expect((mcpServer as any).handleVectorSearch).toBe(vectorSearch);
  });

  it('the dispatch switch calls the service functions and keeps no inline handlers', () => {
    expect(mcpServerSource).toContain(
      "case 'search_memories': result = await searchMemories(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'vector_search': result = await vectorSearch(args); break;",
    );
    expect(mcpServerSource).not.toMatch(/function handle(SearchMemories|VectorSearch)\b/);
    expect(mcpServerSource).not.toMatch(/async function gatherVectorCandidates\b/);
  });

  it('the service imports only Memory Access and kernel modules', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(
      /from\s+['"][^'"]*services\/(processing|integration|mission-cognition)\//,
    );
  });
});
