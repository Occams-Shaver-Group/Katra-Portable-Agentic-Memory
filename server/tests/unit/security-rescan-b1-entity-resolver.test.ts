/**
 * Security rescan regression tests — entity resolver preferredId ownership:
 *  - a caller-supplied preferredId cannot overwrite another identity's node
 *  - same-owner and unused preferred ids still work
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  upserts: [] as any[],
  existing: new Map<string, any>(),
  findOneFilters: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      find: () => {
        const cursor: any = {
          limit: () => cursor,
          toArray: async () => [],
        };
        return cursor;
      },
      findOne: async (filter: any) => {
        state.findOneFilters.push(filter);
        return state.existing.get(filter?.id) ?? null;
      },
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/services/memory/memory-manager.js', () => ({
  MemoryManager: {
    get_instance: () => ({
      upsert_node: async (node: any) => {
        state.upserts.push(node);
      },
    }),
  },
}));

import { entityResolver } from '../../src/services/memory/entity-resolver.js';

beforeEach(() => {
  state.upserts = [];
  state.existing = new Map();
  state.findOneFilters = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('entity resolver — preferredId ownership guard', () => {
  it('ignores a preferredId owned by another identity and generates a fresh id', async () => {
    state.existing.set('victim-node', {
      id: 'victim-node',
      user_id: 'victim',
      properties: { user_id: 'victim', name: 'Victim Entity' },
    });

    const resolved = await entityResolver.resolveEntity({
      userId: 'attacker',
      sessionId: 'sess-1',
      entityText: 'Brand New Entity',
      entityType: 'concept',
      preferredId: 'victim-node',
    });

    expect(resolved.canonicalId).not.toBe('victim-node');
    expect(resolved.canonicalId).toMatch(/^entity_/);
    expect(state.upserts).toHaveLength(1);
    expect(state.upserts[0].id).toBe(resolved.canonicalId);
    expect(state.upserts[0].user_id).toBe('attacker');
    expect(state.upserts[0].properties.user_id).toBe('attacker');
    // Victim's existing node is untouched.
    expect(state.existing.get('victim-node').user_id).toBe('victim');
  });

  it('accepts a preferredId owned by the requesting user', async () => {
    state.existing.set('own-node', {
      id: 'own-node',
      user_id: 'alice',
      properties: { user_id: 'alice', name: 'Old Name' },
    });

    const resolved = await entityResolver.resolveEntity({
      userId: 'alice',
      entityText: 'Another Unique Entity',
      entityType: 'concept',
      preferredId: 'own-node',
    });

    expect(resolved.canonicalId).toBe('own-node');
    expect(state.upserts[0].id).toBe('own-node');
    expect(state.upserts[0].user_id).toBe('alice');
  });

  it('accepts an unused well-formed preferredId', async () => {
    const resolved = await entityResolver.resolveEntity({
      userId: 'alice',
      entityText: 'Fresh Entity',
      preferredId: 'new-node-id',
    });
    expect(resolved.canonicalId).toBe('new-node-id');
    expect(state.upserts[0].id).toBe('new-node-id');
  });

  it.each([
    ['control characters', 'bad\nnode'],
    ['too long', 'x'.repeat(201)],
    ['blank', '   '],
  ])('rejects malformed preferredId (%s) and generates a fresh id', async (_label, preferredId) => {
    const resolved = await entityResolver.resolveEntity({
      userId: 'alice',
      entityText: 'Some Entity',
      preferredId,
    });
    expect(resolved.canonicalId).toMatch(/^entity_/);
    expect(state.upserts[0].id).toBe(resolved.canonicalId);
  });
});
