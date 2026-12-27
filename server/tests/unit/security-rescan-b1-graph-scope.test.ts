/**
 * Security rescan regression tests: explore_graph endpoint resolution stays
 * scoped to the caller's identity (no cross-identity node-name leakage).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  finds: [] as Array<{ collection: string; filter: any }>,
  nodes: [] as any[],
  edges: [] as any[],
}));

function matches(doc: any, filter: any): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (filter.$or) return filter.$or.some((f: any) => matches(doc, f));
  if (filter.$and) return filter.$and.every((f: any) => matches(doc, f));
  for (const [k, v] of Object.entries(filter)) {
    if (v && typeof v === 'object' && '$in' in (v as any)) {
      if (!(v as any).$in.includes(doc[k])) return false;
    } else if (doc[k] !== v) {
      return false;
    }
  }
  return true;
}

const cursor = (items: any[]): any => {
  const c: any = {
    sort: () => c,
    limit: () => c,
    toArray: async () => items,
  };
  return c;
};

vi.mock('../../src/database/connection.js', () => ({
  is_database_connected: () => true,
  get_database: () => ({
    collection: (name: string) => ({
      find: (filter: any) => {
        h.finds.push({ collection: name, filter });
        if (name === 'knowledge_nodes') {
          return cursor(h.nodes.filter((d) => matches(d, filter)));
        }
        if (name === 'knowledge_relationships') {
          return cursor(h.edges.filter((d) => matches(d, filter)));
        }
        if (name === 'memory_nodes') {
          return cursor([]);
        }
        if (name === 'memory_edges') {
          return cursor([]);
        }
        return cursor([]);
      },
    }),
  }),
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  buildScopeFilter: async (userId?: string) => ({ user_id: userId }),
}));

vi.mock('../../src/services/memory/working-memory-service.js', () => ({
  working_memory_service: {},
}));

vi.mock('../../src/services/processing/goal-manager.js', () => ({
  GoalManager: { get_instance: () => ({}) },
}));

import { handleExploreGraph } from '../../src/services/orchestration/mcp-history-graph-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

beforeEach(() => {
  h.finds = [];
  h.nodes = [
    { id: 'n1', user_id: 'alice', properties: { name: 'Alpha' } },
    { id: 'n2', user_id: 'bob', properties: { name: 'BOB-SECRET-NODE' } },
    { id: 'n3', user_id: 'alice', properties: { name: 'Gamma' } },
  ];
  h.edges = [
    { from_id: 'n1', to_id: 'n3', relationship_type: 'links' },
    { from_id: 'n1', to_id: 'n2', relationship_type: 'leaks' },
  ];
});

describe('explore_graph — edge endpoint resolution is identity scoped', () => {
  it('scopes follow-up endpoint lookups and never reveals another identity node name', async () => {
    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      handleExploreGraph({ include_edges: true }),
    );
    const text = result[0].text;

    expect(text).toContain('Alpha');
    expect(text).toContain('Gamma');
    expect(text).not.toContain('BOB-SECRET-NODE');

    const nodeFinds = h.finds.filter((f) => f.collection === 'knowledge_nodes');
    expect(nodeFinds).toHaveLength(2);
    expect(nodeFinds[0].filter).toEqual({ user_id: 'alice' });
    expect(nodeFinds[1].filter).toEqual({
      user_id: 'alice',
      id: { $in: ['n2'] },
    });

    const legacyFinds = h.finds.filter((f) => f.collection === 'memory_nodes');
    expect(legacyFinds.length).toBeGreaterThanOrEqual(2);
    for (const find of legacyFinds) {
      expect(find.filter).toMatchObject({ user_id: 'alice' });
    }
  });
});
