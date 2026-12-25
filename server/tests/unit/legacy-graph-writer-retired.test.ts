/**
 * Unit tests: legacy graph writer retired (F7.4).
 *
 * `SemanticMemoryService` writes triplets into the unified knowledge graph
 * (`knowledge_nodes` / `knowledge_relationships`) and maps those documents back
 * to the legacy `MemoryNode` / `MemoryEdge` shapes for its readers;
 * `MemorySynthesisService` reads and guards the unified collections. Neither
 * service references the legacy `memory_nodes` / `memory_edges` collections.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Db } from 'mongodb';

const h = vi.hoisted(() => ({
  db: null as any,
  triplets: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.db !== null,
  connect_to_mongodb: async () => h.db,
  close_connection: async () => {},
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    extractJson: async () => ({ triplets: h.triplets }),
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { SemanticMemoryService } from '../../src/services/memory/semantic-memory-service.js';
import { MemorySynthesisService } from '../../src/services/memory/memory-synthesis-service.js';
import { invalidateScopeCache } from '../../src/services/memory/memory-scope-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const ALPHA_BETA_TRIPLET = {
  source: 'Alpha',
  sourceType: 'ENTITY',
  relationship: 'relates to',
  target: 'Beta',
  targetType: 'ENTITY',
};

function getPath(doc: Record<string, any>, path: string): any {
  return path
    .split('.')
    .reduce<any>(
      (cur, part) => (cur === null || cur === undefined ? undefined : cur[part]),
      doc,
    );
}

/**
 * FakeDb's `matches` handles equality plus a few scalar operators; the
 * synthesis service also uses `$or` / `$and` / `$regex` / `$gt`, which the
 * real driver evaluates natively. Reads go through an operator-aware view of
 * the same FakeDb including the same documents.
 */
function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, raw]) => {
    if (key === '$or') {
      return Array.isArray(raw) && raw.some((sub) => matchesFilter(doc, sub));
    }
    if (key === '$and') {
      return Array.isArray(raw) && raw.every((sub) => matchesFilter(doc, sub));
    }
    const value = getPath(doc, key);
    if (raw instanceof RegExp) return typeof value === 'string' && raw.test(value);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const cond = raw as Record<string, any>;
      if ('$regex' in cond) {
        if (typeof value !== 'string') return false;
        const re =
          cond.$regex instanceof RegExp
            ? cond.$regex
            : new RegExp(cond.$regex, cond.$options ?? '');
        return re.test(value);
      }
      if ('$in' in cond) return Array.isArray(cond.$in) && cond.$in.includes(value);
      if ('$ne' in cond) return value !== cond.$ne;
      if ('$exists' in cond) return cond.$exists ? value !== undefined : value === undefined;
      if ('$gt' in cond) return value !== undefined && value > cond.$gt;
      if ('$gte' in cond) return value !== undefined && value >= cond.$gte;
      if ('$lt' in cond) return value !== undefined && value < cond.$lt;
      if ('$lte' in cond) return value !== undefined && value <= cond.$lte;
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
            return (filter: Record<string, any> = {}, opts?: any) => {
              let candidates = target.docs.filter((doc: Record<string, any>) =>
                matchesFilter(doc, filter),
              );
              const cursor: any = {
                sort: (spec: Record<string, 1 | -1>) => {
                  for (const [field, dir] of Object.entries(spec)) {
                    candidates = [...candidates].sort((a, b) => {
                      const av = getPath(a, field) ?? 0;
                      const bv = getPath(b, field) ?? 0;
                      const cmp =
                        typeof av === 'string' || typeof bv === 'string'
                          ? String(av).localeCompare(String(bv))
                          : (av as number) - (bv as number);
                      return dir === 1 ? cmp : -cmp;
                    });
                  }
                  return cursor;
                },
                limit: (n: number) => {
                  candidates = candidates.slice(0, n);
                  return cursor;
                },
                skip: (n: number) => {
                  candidates = candidates.slice(n);
                  return cursor;
                },
                toArray: async () => structuredClone(candidates),
              };
              if (opts?.sort) cursor.sort(opts.sort);
              if (opts?.skip) cursor.skip(opts.skip);
              if (opts?.limit) cursor.limit(opts.limit);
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

describe('SemanticMemoryService — unified knowledge graph write target', () => {
  let fake: FakeDb;
  let sms: SemanticMemoryService;

  beforeEach(() => {
    fake = new FakeDb();
    h.db = fake.asDb();
    h.triplets = [ALPHA_BETA_TRIPLET];
    invalidateScopeCache();
    sms = new SemanticMemoryService(fake.asDb());
  });

  it('writes nodes and edges only into knowledge_nodes / knowledge_relationships', async () => {
    await sms.compactEpisodicToGraph('alice', 'ev1', 'Alpha relates to Beta');

    const nodes = fake.collection('knowledge_nodes').docs;
    expect(nodes).toHaveLength(2);
    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect([...byId.keys()].sort()).toEqual(['node_alice_alpha', 'node_alice_beta']);

    expect(byId.get('node_alice_alpha')).toMatchObject({
      id: 'node_alice_alpha',
      user_id: 'alice',
      name: 'Alpha',
      node_type: 'ENTITY',
      type: 'ENTITY',
      properties: { name: 'Alpha', user_id: 'alice' },
    });
    expect(byId.get('node_alice_beta')).toMatchObject({
      id: 'node_alice_beta',
      user_id: 'alice',
      name: 'Beta',
      node_type: 'ENTITY',
      type: 'ENTITY',
      properties: { name: 'Beta', user_id: 'alice' },
    });
    expect(byId.get('node_alice_alpha')!.created_at).toBeInstanceOf(Date);
    expect(byId.get('node_alice_alpha')!.updated_at).toBeInstanceOf(Date);

    const edges = fake.collection('knowledge_relationships').docs;
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      from_id: 'node_alice_alpha',
      to_id: 'node_alice_beta',
      relationship_type: 'RELATES_TO',
      user_id: 'alice',
      strength: 1,
      access_count: 1,
      properties: {
        weight: 1,
        confidence: 1,
        source_episodic_ids: ['ev1'],
      },
    });
    expect(edges[0].created_at).toBeInstanceOf(Date);
    expect(edges[0].updated_at).toBeInstanceOf(Date);
    expect(edges[0].last_accessed_at).toBeInstanceOf(Date);

    expect(fake.collection('memory_nodes').docs).toHaveLength(0);
    expect(fake.collection('memory_edges').docs).toHaveLength(0);
  });

  it('reinforces repeated mentions without duplicating nodes, edges or episodic ids', async () => {
    await sms.compactEpisodicToGraph('alice', 'ev1', 'Alpha relates to Beta');
    const firstCreatedAt = fake.collection('knowledge_relationships').docs[0].created_at;

    await sms.compactEpisodicToGraph('alice', 'ev2', 'Alpha relates to Beta');

    expect(fake.collection('knowledge_nodes').docs).toHaveLength(2);
    const edges = fake.collection('knowledge_relationships').docs;
    expect(edges).toHaveLength(1);
    expect(edges[0].strength).toBe(2);
    expect(edges[0].properties.weight).toBe(2);
    expect(edges[0].access_count).toBe(2);
    expect(edges[0].properties.source_episodic_ids).toEqual(['ev1', 'ev2']);
    expect(edges[0].created_at).toEqual(firstCreatedAt);

    await sms.compactEpisodicToGraph('alice', 'ev2', 'Alpha relates to Beta');
    const replayed = fake.collection('knowledge_relationships').docs;
    expect(replayed).toHaveLength(1);
    expect(replayed[0].properties.source_episodic_ids).toEqual(['ev1', 'ev2']);
    expect(replayed[0].properties.source_episodic_ids).toHaveLength(2);
    expect(fake.collection('knowledge_nodes').docs).toHaveLength(2);
  });

  it('maps unified documents back to MemoryNode and MemoryEdge shapes', async () => {
    await sms.compactEpisodicToGraph('alice', 'ev1', 'Alpha relates to Beta');
    await sms.compactEpisodicToGraph('alice', 'ev2', 'Alpha relates to Beta');

    const nodes = await sms.getAllNodes('alice');
    expect(nodes).toHaveLength(2);
    const alpha = nodes.find((n) => n._id === 'node_alice_alpha')!;
    expect(alpha).toMatchObject({
      _id: 'node_alice_alpha',
      user_id: 'alice',
      label: 'Alpha',
      type: 'ENTITY',
      attributes: { name: 'Alpha', user_id: 'alice' },
    });
    expect((alpha as unknown as Record<string, unknown>).id).toBe('node_alice_alpha');
    expect(nodes.some((n) => n._id === 'node_alice_beta' && n.label === 'Beta')).toBe(true);

    const edges = await sms.getTopEdges('alice', 10);
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      _id: 'node_alice_alpha_RELATES_TO_node_alice_beta',
      user_id: 'alice',
      source: 'node_alice_alpha',
      target: 'node_alice_beta',
      relationship: 'RELATES_TO',
      weight: 2,
      confidence: 1,
    });
    expect(edges[0].source_episodic_ids).toHaveLength(2);
    expect(edges[0].updated_at).toBeInstanceOf(Date);

    await fake.collection('knowledge_nodes').insertOne({
      id: 'node_bob_gamma',
      user_id: 'bob',
      name: 'Gamma',
      type: 'CONCEPT',
    });
    await expect(sms.countMemoryNodes()).resolves.toBe(3);
  });
});

describe('MemorySynthesisService — unified knowledge graph read target', () => {
  let fake: FakeDb;
  let synthesis: MemorySynthesisService;

  beforeEach(async () => {
    fake = new FakeDb();
    h.db = fake.asDb();
    invalidateScopeCache();

    await fake.collection('knowledge_nodes').insertOne({
      id: 'node_alice_alpha',
      user_id: 'alice',
      name: 'Alpha',
      type: 'CONCEPT',
      properties: { name: 'Alpha', user_id: 'alice' },
    });
    await fake.collection('knowledge_nodes').insertOne({
      id: 'node_alice_beta',
      user_id: 'alice',
      name: 'Beta',
      type: 'CONCEPT',
      properties: { name: 'Beta', user_id: 'alice' },
    });
    await fake.collection('knowledge_nodes').insertOne({
      id: 'node_bob_alpha',
      user_id: 'bob',
      name: 'Gamma',
      type: 'CONCEPT',
      properties: { name: 'Gamma', user_id: 'bob' },
    });
    await fake.collection('knowledge_relationships').insertOne({
      from_id: 'node_alice_alpha',
      to_id: 'node_alice_beta',
      relationship_type: 'RELATES_TO',
      user_id: 'alice',
      strength: 3,
      properties: { confidence: 0.9 },
    });
    await fake.collection('knowledge_relationships').insertOne({
      from_id: 'node_bob_alpha',
      to_id: 'node_bob_alpha',
      relationship_type: 'SELF',
      user_id: 'bob',
      strength: 9,
      properties: { confidence: 0.9 },
    });

    synthesis = new MemorySynthesisService(operatorAwareDb(fake));
  });

  it('getGraphContextAsString formats alice edges and never leaks bob data', async () => {
    const context = await synthesis.getGraphContextAsString(['alpha'], 'alice');

    expect(context).toContain('Alpha');
    expect(context).toContain('--[RELATES_TO]-->');
    expect(context).toContain('Beta');
    expect(context).toContain('(Strength: 3)');
    expect(context).not.toContain('Gamma');
    expect(context).not.toContain('SELF');
    expect(context).not.toContain('node_bob_alpha');
  });

  it('getDeepGraphContext walks unified edges from fuzzy-matched seeds scoped to the caller', async () => {
    const result = await synthesis.getDeepGraphContext(['alpha'], 'alice', 2);

    expect(result.total_edges).toBe(1);
    expect(result.total_nodes).toBe(2);
    expect(result.context).toContain('Alpha');
    expect(result.context).toContain('RELATES_TO');
    expect(result.context).toContain('Beta');
    expect(result.context).not.toContain('Gamma');
    expect(result.context).not.toContain('SELF');
  });

  it('a bob-scoped call sees only bob edge', async () => {
    await runWithCaller({ user_id: 'bob', trusted: true }, async () => {
      const bobContext = await synthesis.getGraphContextAsString(['gamma'], 'bob');
      expect(bobContext).toContain('Gamma');
      expect(bobContext).toContain('--[SELF]-->');
      expect(bobContext).toContain('(Strength: 9)');
      expect(bobContext).not.toContain('Alpha');
      expect(bobContext).not.toContain('RELATES_TO');

      const bobDeep = await synthesis.getDeepGraphContext(['gamma'], 'bob', 2);
      expect(bobDeep.total_edges).toBe(1);
      expect(bobDeep.context).toContain('Gamma');
      expect(bobDeep.context).toContain('SELF');
      expect(bobDeep.context).not.toContain('RELATES_TO');
    });
  });
});

describe('legacy graph writer retired — source hygiene', () => {
  const readSource = (file: string) =>
    readFileSync(new URL(`../../src/services/memory/${file}`, import.meta.url), 'utf8');

  for (const file of ['semantic-memory-service.ts', 'memory-synthesis-service.ts']) {
    it(`${file} has no memory_nodes / memory_edges references`, () => {
      const src = readSource(file);
      expect(src).not.toContain('memory_nodes');
      expect(src).not.toContain('memory_edges');
      expect(src).not.toContain(".collection('memory_nodes')");
      expect(src).not.toContain(".collection('memory_edges')");
      expect(src).not.toContain("assertVaultCollectionAllowed('memory_nodes'");
      expect(src).not.toContain("assertVaultCollectionAllowed('memory_edges'");
    });
  }

  it('semantic-memory-service writes and reads the unified collections', () => {
    const src = readSource('semantic-memory-service.ts');
    expect(src).toContain(".collection('knowledge_nodes')");
    expect(src).toContain(".collection('knowledge_relationships')");
  });

  it('memory-synthesis-service guards and reads the unified collections', () => {
    const src = readSource('memory-synthesis-service.ts');
    expect(src).toContain("assertVaultCollectionAllowed('knowledge_nodes'");
    expect(src).toContain("assertVaultCollectionAllowed('knowledge_relationships'");
    expect(src).toContain(".collection('knowledge_nodes')");
    expect(src).toContain(".collection('knowledge_relationships')");
  });
});
