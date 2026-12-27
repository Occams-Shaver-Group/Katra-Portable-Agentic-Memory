import { describe, it, expect, vi } from 'vitest';
import type { Db } from 'mongodb';

const h = vi.hoisted(() => ({
  scopeCalls: [] as Array<string | undefined>,
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  buildScopeFilter: async (userId?: string) => {
    h.scopeCalls.push(userId);
    return { user_id: userId ?? '__missing__' };
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { readLegacyKnowledgeRelationships } from '../../src/services/memory/knowledge-graph-dual-read.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, raw]) => {
    if (key === '$and') {
      return Array.isArray(raw) && raw.every((sub) => matchesFilter(doc, sub));
    }
    if (key === '$or') {
      return Array.isArray(raw) && raw.some((sub) => matchesFilter(doc, sub));
    }
    const value = doc[key];
    if (raw && typeof raw === 'object' && '$in' in raw) {
      return Array.isArray(raw.$in) && raw.$in.includes(value);
    }
    return value === raw;
  });
}

function operatorAwareDb(fakeDb: FakeDb): Db {
  const views = new Map<string, any>();
  return {
    collection: (name: string) => {
      if (views.has(name)) return views.get(name);
      const base = fakeDb.collection(name);
      const view = new Proxy(base as any, {
        get(target, prop) {
          if (prop === 'find') {
            return (filter: Record<string, any> = {}) => {
              let candidates = target.docs.filter((doc: any) =>
                matchesFilter(doc, filter),
              );
              const cursor: any = {
                sort: () => cursor,
                limit: (n: number) => {
                  candidates = candidates.slice(0, n);
                  return cursor;
                },
                toArray: async () => structuredClone(candidates),
              };
              return cursor;
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      views.set(name, view);
      return view;
    },
  } as unknown as Db;
}

describe('security rescan — legacy relationship dual-read enforces scope', () => {
  it('returns only edges within the provided scopeFilter', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-alice',
      user_id: 'alice',
      source: 'n1',
      target: 'n2',
      relationship: 'knows',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-bob',
      user_id: 'bob',
      source: 'n1',
      target: 'n3',
      relationship: 'secret-link',
    });
    const db = operatorAwareDb(fakeDb);

    const edges = await readLegacyKnowledgeRelationships(db, {
      scopeFilter: { user_id: 'alice' },
      nodeIds: ['n1'],
      limit: 10,
    });

    expect(edges.map((e) => e.legacy_id)).toEqual(['e-alice']);
    expect(edges.some((e) => e.legacy_id === 'e-bob')).toBe(false);
  });

  it('derives the scope from the current caller when scopeFilter is omitted', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-alice',
      user_id: 'alice',
      source: 'n1',
      target: 'n2',
      relationship: 'knows',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-bob',
      user_id: 'bob',
      source: 'n1',
      target: 'n2',
      relationship: 'knows',
    });
    const db = operatorAwareDb(fakeDb);

    const edges = await runWithCaller(
      { user_id: 'alice', trusted: false, resolved: true },
      () =>
        readLegacyKnowledgeRelationships(db, {
          nodeIds: ['n1'],
          limit: 10,
        }),
    );

    expect(h.scopeCalls).toEqual(['alice']);
    expect(edges.map((e) => e.legacy_id)).toEqual(['e-alice']);
  });

  it('keeps an $or scope filter intact alongside the edge endpoint $or (no collision)', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-alice-private',
      user_id: 'alice',
      source: 'n1',
      target: 'n2',
      relationship: 'knows',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-teams',
      user_id: 'carol',
      shared_id: 'team-x',
      source: 'n1',
      target: 'n2',
      relationship: 'teams',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-other',
      user_id: 'dave',
      source: 'n1',
      target: 'n2',
      relationship: 'other',
    });
    const db = operatorAwareDb(fakeDb);

    const edges = await readLegacyKnowledgeRelationships(db, {
      scopeFilter: { $or: [{ user_id: 'alice' }, { shared_id: 'team-x' }] },
      nodeIds: ['n1'],
      limit: 10,
    });

    expect(edges.map((e) => e.legacy_id).sort()).toEqual(['e-alice-private', 'e-teams']);
  });
});
