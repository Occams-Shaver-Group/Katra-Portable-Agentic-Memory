/**
 * Unit tests: Knowledge-graph backfill migration + dual-read (F6.2).
 *
 * Covers:
 *  - the legacy -> unified document mappings (exact shapes, defaults, timestamps);
 *  - the registered backfill (migration report, ledger, legacy untouched);
 *  - idempotency (ledger skip and provenance-based skip);
 *  - conflict handling (native collisions and malformed legacy docs);
 *  - dry-run (report computed, no writes, no ledger);
 *  - reverse (deletes only provenance-tagged docs, ledger cleanup, not-applied);
 *  - the dual-read merge helpers and legacy readers (scope, regex escaping,
 *    edge endpoint filter, id lookup, empty ids);
 *  - explore_graph end-to-end dual-read: unmigrated legacy nodes/edges render,
 *    colliding ids are not duplicated, and missing legacy endpoints resolve.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Db } from 'mongodb';

const h = vi.hoisted(() => ({
  connected: true,
  db: null as any,
  scopeCalls: [] as (string | undefined)[],
}));

vi.mock('../../src/database/connection.js', () => ({
  is_database_connected: () => h.connected,
  get_database: () => h.db,
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  buildScopeFilter: async (userId?: string) => {
    h.scopeCalls.push(userId);
    return { user_id: userId };
  },
}));

vi.mock('../../src/services/memory/working-memory-service.js', () => ({
  working_memory_service: {},
}));

vi.mock('../../src/services/processing/goal-manager.js', () => ({
  GoalManager: { get_instance: () => ({}) },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  KNOWLEDGE_GRAPH_MIGRATION_ID,
  knowledgeGraphBackfillMigration,
  memoryNodeToKnowledgeNode,
  memoryEdgeToKnowledgeRelationship,
  registerKnowledgeGraphDataMigration,
} from '../../src/services/memory/knowledge-graph-migration.js';
import {
  mergeKnowledgeNodes,
  mergeKnowledgeRelationships,
  readLegacyKnowledgeNodes,
  readLegacyKnowledgeRelationships,
  findLegacyKnowledgeNodesByIds,
} from '../../src/services/memory/knowledge-graph-dual-read.js';
import {
  DATA_MIGRATIONS_COLLECTION,
  MIGRATION_SNAPSHOTS_COLLECTION,
  clearRegisteredDataMigrations,
  listRegisteredDataMigrations,
  runRegisteredDataMigrations,
  reverseRegisteredDataMigration,
} from '../../src/kernel/bootstrap/data-migrations.js';
import { handleExploreGraph } from '../../src/services/orchestration/mcp-history-graph-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const NOW = new Date('2026-12-25T10:00:00.000Z');
const T1 = new Date('2026-01-01T00:00:00.000Z');
const T2 = new Date('2026-01-02T00:00:00.000Z');
const T3 = new Date('2026-01-03T00:00:00.000Z');
const T4 = new Date('2026-01-04T00:00:00.000Z');
const T5 = new Date('2025-12-31T00:00:00.000Z');
const T6 = new Date('2025-12-30T00:00:00.000Z');
const T7 = new Date('2025-12-29T00:00:00.000Z');
const T0 = new Date('2025-12-28T00:00:00.000Z');

/**
 * FakeDb's `matches` handles equality + a few operators; the dual-read queries
 * additionally use `$or` and `$regex` (a real driver evaluates those natively),
 * so the tests wrap a FakeDb collection in an operator-aware `find`.
 */
function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, raw]) => {
    if (key === '$or') {
      return (
        Array.isArray(raw) &&
        raw.some((sub) => matchesFilter(doc, sub as Record<string, any>))
      );
    }
    if (key === '$and') {
      return (
        Array.isArray(raw) &&
        raw.every((sub) => matchesFilter(doc, sub as Record<string, any>))
      );
    }
    const value = key.includes('.')
      ? key
          .split('.')
          .reduce<any>((cur, part) => (cur === null || cur === undefined ? undefined : cur[part]), doc)
      : doc[key];
    if (raw instanceof RegExp) return typeof value === 'string' && raw.test(value);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const cond = raw as Record<string, any>;
      if (cond.$regex instanceof RegExp) {
        return typeof value === 'string' && cond.$regex.test(value);
      }
      if ('$in' in cond) return Array.isArray(cond.$in) && cond.$in.includes(value);
      if ('$ne' in cond) return value !== cond.$ne;
      if ('$exists' in cond) return cond.$exists ? value !== undefined : value === undefined;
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
                      const av = a[field] ?? 0;
                      const bv = b[field] ?? 0;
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

async function seedLegacyGraph(fakeDb: FakeDb): Promise<void> {
  await fakeDb.collection('memory_nodes').insertOne({
    _id: 'n1',
    user_id: 'alice',
    label: 'Alpha',
    type: 'person',
    attributes: { role: 'friend' },
    created_at: T1,
    updated_at: T2,
  });
  await fakeDb.collection('memory_nodes').insertOne({
    _id: 'n2',
    user_id: 'alice',
    label: 'Beta',
  });
  await fakeDb.collection('memory_edges').insertOne({
    _id: 'e1',
    user_id: 'alice',
    source: 'n1',
    target: 'n2',
    relationship: 'knows',
    weight: 0.75,
    confidence: 0.85,
    source_episodic_ids: ['ep-1'],
    updated_at: T2,
  });
  await fakeDb.collection('memory_edges').insertOne({
    _id: 'e2',
    user_id: 'alice',
    source: 'n2',
    target: 'n1',
    relationship: 'likes',
  });
}

beforeEach(() => {
  h.connected = true;
  h.db = null;
  h.scopeCalls = [];
  clearRegisteredDataMigrations();
});

afterEach(() => {
  clearRegisteredDataMigrations();
  vi.restoreAllMocks();
});

describe('legacy -> unified document mapping', () => {
  it('maps a memory_nodes doc to the exact knowledge_nodes shape', () => {
    const mapped = memoryNodeToKnowledgeNode(
      {
        _id: 'legacy-node-1',
        user_id: 'alice',
        label: 'Alpha',
        type: 'person',
        attributes: { role: 'friend', name: 'stale', user_id: 'stale-user' },
        created_at: T1,
        updated_at: T2,
      },
      NOW,
    );

    expect(mapped).toEqual({
      id: 'legacy-node-1',
      user_id: 'alice',
      type: 'person',
      properties: { role: 'friend', name: 'Alpha', user_id: 'alice' },
      name: 'Alpha',
      node_type: 'person',
      created_at: T1,
      updated_at: T2,
      legacy_source: 'memory_nodes',
      legacy_id: 'legacy-node-1',
    });
    expect('_id' in mapped).toBe(false);
  });

  it('applies node defaults: type entity, label fallback to id, timestamps fall back to now', () => {
    const mapped = memoryNodeToKnowledgeNode(
      { _id: 42, user_id: 'alice' },
      NOW,
    );

    expect(mapped).toEqual({
      id: '42',
      user_id: 'alice',
      type: 'entity',
      properties: { name: '42', user_id: 'alice' },
      name: '42',
      node_type: 'entity',
      created_at: NOW,
      updated_at: NOW,
      legacy_source: 'memory_nodes',
      legacy_id: '42',
    });
  });

  it('falls back between created_at and updated_at before using now', () => {
    const fromUpdated = memoryNodeToKnowledgeNode(
      { _id: 'u', user_id: 'alice', label: 'U', updated_at: T2 },
      NOW,
    );
    expect(fromUpdated.created_at).toEqual(T2);
    expect(fromUpdated.updated_at).toEqual(T2);

    const fromCreated = memoryNodeToKnowledgeNode(
      { _id: 'c', user_id: 'alice', label: 'C', created_at: T1 },
      NOW,
    );
    expect(fromCreated.created_at).toEqual(T1);
    expect(fromCreated.updated_at).toEqual(T1);
  });

  it('maps a memory_edges doc to the exact knowledge_relationships shape', () => {
    const mapped = memoryEdgeToKnowledgeRelationship(
      {
        _id: 'legacy-edge-1',
        user_id: 'alice',
        source: 'legacy-node-1',
        target: 'legacy-node-2',
        relationship: 'knows',
        weight: 0.75,
        confidence: 0.85,
        source_episodic_ids: ['ep-1', 'ep-2'],
        updated_at: T2,
      },
      NOW,
    );

    expect(mapped).toEqual({
      from_id: 'legacy-node-1',
      to_id: 'legacy-node-2',
      relationship_type: 'knows',
      user_id: 'alice',
      strength: 0.75,
      properties: {
        weight: 0.75,
        confidence: 0.85,
        source_episodic_ids: ['ep-1', 'ep-2'],
        legacy_id: 'legacy-edge-1',
      },
      created_at: T2,
      updated_at: T2,
      last_accessed_at: T2,
      access_count: 0,
      legacy_source: 'memory_edges',
      legacy_id: 'legacy-edge-1',
    });
    expect('_id' in mapped).toBe(false);
  });

  it('applies edge defaults: weight 1, confidence 0, empty episodic ids, now timestamps', () => {
    const mapped = memoryEdgeToKnowledgeRelationship(
      { _id: 'e-min', user_id: 'alice', source: 'a', target: 'b', relationship: 'rel' },
      NOW,
    );

    expect(mapped).toEqual({
      from_id: 'a',
      to_id: 'b',
      relationship_type: 'rel',
      user_id: 'alice',
      strength: 1,
      properties: { weight: 1, confidence: 0, source_episodic_ids: [], legacy_id: 'e-min' },
      created_at: NOW,
      updated_at: NOW,
      last_accessed_at: NOW,
      access_count: 0,
      legacy_source: 'memory_edges',
      legacy_id: 'e-min',
    });
  });
});

describe('registration', () => {
  it('registers the backfill once by id (repeated registration is idempotent)', () => {
    registerKnowledgeGraphDataMigration();
    registerKnowledgeGraphDataMigration();

    expect(listRegisteredDataMigrations()).toEqual([KNOWLEDGE_GRAPH_MIGRATION_ID]);
    expect(knowledgeGraphBackfillMigration.id).toBe(KNOWLEDGE_GRAPH_MIGRATION_ID);
    expect(typeof knowledgeGraphBackfillMigration.run).toBe('function');
    expect(typeof knowledgeGraphBackfillMigration.reverse).toBe('function');
  });
});

describe('backfill migration', () => {
  it('copies 2 legacy nodes + 2 legacy edges into the unified graph and records the report + ledger', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyGraph(fakeDb);
    registerKnowledgeGraphDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.ran).toEqual([KNOWLEDGE_GRAPH_MIGRATION_ID]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.entries).toEqual([
      {
        id: KNOWLEDGE_GRAPH_MIGRATION_ID,
        status: 'applied',
        report: {
          scanned: 4,
          migrated: 4,
          skipped: 0,
          conflicts: 0,
          details: {
            nodes: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
            edges: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
          },
        },
      },
    ]);

    const nodes = fakeDb.collection('knowledge_nodes').docs;
    expect(nodes).toHaveLength(2);
    expect(nodes.find((d) => d.id === 'n1')).toEqual({
      id: 'n1',
      user_id: 'alice',
      type: 'person',
      properties: { role: 'friend', name: 'Alpha', user_id: 'alice' },
      name: 'Alpha',
      node_type: 'person',
      created_at: T1,
      updated_at: T2,
      legacy_source: 'memory_nodes',
      legacy_id: 'n1',
    });
    expect(nodes.find((d) => d.id === 'n2')).toEqual({
      id: 'n2',
      user_id: 'alice',
      type: 'entity',
      properties: { name: 'Beta', user_id: 'alice' },
      name: 'Beta',
      node_type: 'entity',
      created_at: NOW,
      updated_at: NOW,
      legacy_source: 'memory_nodes',
      legacy_id: 'n2',
    });

    const edges = fakeDb.collection('knowledge_relationships').docs;
    expect(edges).toHaveLength(2);
    expect(edges.find((d) => d.legacy_id === 'e1')).toMatchObject({
      from_id: 'n1',
      to_id: 'n2',
      relationship_type: 'knows',
      strength: 0.75,
      properties: {
        weight: 0.75,
        confidence: 0.85,
        source_episodic_ids: ['ep-1'],
        legacy_id: 'e1',
      },
      created_at: T2,
      updated_at: T2,
      last_accessed_at: T2,
      access_count: 0,
      legacy_source: 'memory_edges',
    });
    expect(edges.find((d) => d.legacy_id === 'e2')).toMatchObject({
      from_id: 'n2',
      to_id: 'n1',
      relationship_type: 'likes',
      strength: 1,
      legacy_source: 'memory_edges',
    });

    // Legacy collections are copied, never moved or deleted.
    expect(fakeDb.collection('memory_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('memory_edges').docs).toHaveLength(2);

    const ledgerRow = await fakeDb
      .collection(DATA_MIGRATIONS_COLLECTION)
      .findOne({ _id: KNOWLEDGE_GRAPH_MIGRATION_ID });
    expect(ledgerRow).toMatchObject({
      _id: KNOWLEDGE_GRAPH_MIGRATION_ID,
      applied_at: NOW,
      report: result.entries[0].report,
    });
  });

  it('is idempotent: a second run is skipped by the ledger and writes nothing', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyGraph(fakeDb);
    registerKnowledgeGraphDataMigration();

    await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const second = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual([KNOWLEDGE_GRAPH_MIGRATION_ID]);
    expect(second.entries).toEqual([{ id: KNOWLEDGE_GRAPH_MIGRATION_ID, status: 'skipped' }]);
    expect(fakeDb.collection('knowledge_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('knowledge_relationships').docs).toHaveLength(2);
  });

  it('skips already-migrated docs by provenance when run again without a ledger row', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyGraph(fakeDb);
    registerKnowledgeGraphDataMigration();

    await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).deleteMany({});

    const rerun = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(rerun.entries).toEqual([
      {
        id: KNOWLEDGE_GRAPH_MIGRATION_ID,
        status: 'applied',
        report: {
          scanned: 4,
          migrated: 0,
          skipped: 4,
          conflicts: 0,
          details: {
            nodes: { scanned: 2, migrated: 0, skipped: 2, conflicts: 0 },
            edges: { scanned: 2, migrated: 0, skipped: 2, conflicts: 0 },
          },
        },
      },
    ]);
    expect(fakeDb.collection('knowledge_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('knowledge_relationships').docs).toHaveLength(2);
  });

  it('counts native collisions and malformed legacy docs as conflicts without overwriting or inserting them', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('knowledge_nodes').insertOne({
      _id: 'native-node',
      id: 'n-conflict',
      name: 'Native Node',
      node_type: 'concept',
      properties: { name: 'Native Node' },
    });
    await fakeDb.collection('knowledge_relationships').insertOne({
      _id: 'native-edge',
      from_id: 'a',
      to_id: 'b',
      relationship_type: 'rel',
      user_id: 'alice',
    });

    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n-conflict',
      user_id: 'alice',
      label: 'Legacy Node',
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n-fresh',
      user_id: 'alice',
      label: 'Fresh',
    });
    await fakeDb.collection('memory_nodes').insertOne({ user_id: 'alice', label: 'No Id' });

    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-conflict',
      user_id: 'alice',
      source: 'a',
      target: 'b',
      relationship: 'rel',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-fresh',
      user_id: 'alice',
      source: 'n-fresh',
      target: 'x',
      relationship: 'points',
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e-bad',
      user_id: 'alice',
      target: 'x',
      relationship: 'missing-source',
    });

    registerKnowledgeGraphDataMigration();
    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const report = result.entries[0].report!;

    expect(report).toEqual({
      scanned: 6,
      migrated: 2,
      skipped: 0,
      conflicts: 4,
      details: {
        nodes: { scanned: 3, migrated: 1, skipped: 0, conflicts: 2 },
        edges: { scanned: 3, migrated: 1, skipped: 0, conflicts: 2 },
      },
    });

    const nodeStats = (report.details as any).nodes;
    const edgeStats = (report.details as any).edges;
    expect(nodeStats.scanned).toBe(
      nodeStats.migrated + nodeStats.skipped + nodeStats.conflicts,
    );
    expect(edgeStats.scanned).toBe(
      edgeStats.migrated + edgeStats.skipped + edgeStats.conflicts,
    );

    // The native node is untouched (no provenance, original name kept).
    expect(await fakeDb.collection('knowledge_nodes').findOne({ id: 'n-conflict' })).toEqual({
      _id: 'native-node',
      id: 'n-conflict',
      name: 'Native Node',
      node_type: 'concept',
      properties: { name: 'Native Node' },
    });
    expect(await fakeDb.collection('knowledge_nodes').findOne({ id: 'n-fresh' })).toMatchObject({
      legacy_source: 'memory_nodes',
      legacy_id: 'n-fresh',
    });
    // The no-_id legacy node was never inserted.
    expect(fakeDb.collection('knowledge_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('knowledge_nodes').docs.some((d) => d.name === 'No Id')).toBe(false);

    // The native edge is untouched.
    expect(
      await fakeDb
        .collection('knowledge_relationships')
        .findOne({ from_id: 'a', to_id: 'b', relationship_type: 'rel' }),
    ).toEqual({
      _id: 'native-edge',
      from_id: 'a',
      to_id: 'b',
      relationship_type: 'rel',
      user_id: 'alice',
    });
    // The invalid edge (no source) was never inserted.
    expect(fakeDb.collection('knowledge_relationships').docs).toHaveLength(2);
    expect(
      fakeDb.collection('knowledge_relationships').docs.some((d) => d.legacy_id === 'e-bad'),
    ).toBe(false);
  });

  it('dry-run computes the same report but writes no docs, no ledger and no snapshots', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyGraph(fakeDb);
    registerKnowledgeGraphDataMigration();

    const dry = await runRegisteredDataMigrations(fakeDb.asDb(), { dryRun: true, now: NOW });

    expect(dry.ran).toEqual([KNOWLEDGE_GRAPH_MIGRATION_ID]);
    expect(dry.entries).toEqual([
      {
        id: KNOWLEDGE_GRAPH_MIGRATION_ID,
        status: 'dry-run',
        report: {
          scanned: 4,
          migrated: 4,
          skipped: 0,
          conflicts: 0,
          details: {
            nodes: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
            edges: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
          },
        },
      },
    ]);

    expect(fakeDb.collection('knowledge_nodes').docs).toHaveLength(0);
    expect(fakeDb.collection('knowledge_relationships').docs).toHaveLength(0);
    expect(
      await fakeDb
        .collection(DATA_MIGRATIONS_COLLECTION)
        .findOne({ _id: KNOWLEDGE_GRAPH_MIGRATION_ID }),
    ).toBeNull();
    expect(
      await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments(),
    ).toBe(0);
    // Legacy collections untouched.
    expect(fakeDb.collection('memory_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('memory_edges').docs).toHaveLength(2);
  });
});

describe('reverse', () => {
  it('deletes exactly the provenance-tagged docs, leaves native + legacy docs, and clears the ledger', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('knowledge_nodes').insertOne({
      _id: 'native-node',
      id: 'native-node',
      name: 'Native Node',
      node_type: 'entity',
      properties: { name: 'Native Node', user_id: 'alice' },
    });
    await fakeDb.collection('knowledge_relationships').insertOne({
      _id: 'native-edge',
      from_id: 'native-node',
      to_id: 'native-node',
      relationship_type: 'self',
    });
    await seedLegacyGraph(fakeDb);
    registerKnowledgeGraphDataMigration();

    await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    const result = await reverseRegisteredDataMigration(fakeDb.asDb(), KNOWLEDGE_GRAPH_MIGRATION_ID);

    expect(result).toEqual({
      id: KNOWLEDGE_GRAPH_MIGRATION_ID,
      status: 'reverted',
      snapshotsRestored: 0,
      report: {
        scanned: 4,
        migrated: 4,
        skipped: 0,
        conflicts: 0,
        details: { nodes: { deleted: 2 }, edges: { deleted: 2 } },
      },
    });

    expect(fakeDb.collection('knowledge_nodes').docs).toEqual([
      {
        _id: 'native-node',
        id: 'native-node',
        name: 'Native Node',
        node_type: 'entity',
        properties: { name: 'Native Node', user_id: 'alice' },
      },
    ]);
    expect(fakeDb.collection('knowledge_relationships').docs).toEqual([
      {
        _id: 'native-edge',
        from_id: 'native-node',
        to_id: 'native-node',
        relationship_type: 'self',
      },
    ]);
    // Legacy collections untouched by the reverse.
    expect(fakeDb.collection('memory_nodes').docs).toHaveLength(2);
    expect(fakeDb.collection('memory_edges').docs).toHaveLength(2);
    expect(
      await fakeDb
        .collection(DATA_MIGRATIONS_COLLECTION)
        .findOne({ _id: KNOWLEDGE_GRAPH_MIGRATION_ID }),
    ).toBeNull();
    expect(
      await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments(),
    ).toBe(0);

    const second = await reverseRegisteredDataMigration(fakeDb.asDb(), KNOWLEDGE_GRAPH_MIGRATION_ID);
    expect(second).toEqual({
      id: KNOWLEDGE_GRAPH_MIGRATION_ID,
      status: 'not-applied',
      snapshotsRestored: 0,
    });
  });
});

describe('dual-read merge helpers', () => {
  it('merges knowledge nodes: primary wins and keeps order, unseen legacy nodes follow', () => {
    const primary = [
      { id: 'n1', name: 'Unified One' },
      { id: 'n2', name: 'Unified Two' },
    ];
    const legacy = [
      { id: 'n1', name: 'Legacy Duplicate' },
      { id: 'L1', name: 'Legacy Only' },
      { id: 'n2', name: 'Legacy Duplicate Two' },
    ];

    const merged = mergeKnowledgeNodes(primary, legacy);

    expect(merged).toEqual([
      { id: 'n1', name: 'Unified One' },
      { id: 'n2', name: 'Unified Two' },
      { id: 'L1', name: 'Legacy Only' },
    ]);
    expect(merged[0]).toBe(primary[0]);
  });

  it('merges relationships by triple (with type fallback): primary wins and keeps order', () => {
    const primary = [
      { from_id: 'a', to_id: 'b', relationship_type: 'knows', weight: 1 },
      { from_id: 'b', to_id: 'c', type: 'fallback' },
    ];
    const legacy = [
      { from_id: 'a', to_id: 'b', relationship_type: 'knows', weight: 2 },
      { from_id: 'b', to_id: 'c', relationship_type: 'fallback', weight: 3 },
      { from_id: 'c', to_id: 'a', relationship_type: 'new' },
    ];

    const merged = mergeKnowledgeRelationships(primary, legacy);

    expect(merged).toEqual([
      { from_id: 'a', to_id: 'b', relationship_type: 'knows', weight: 1 },
      { from_id: 'b', to_id: 'c', type: 'fallback' },
      { from_id: 'c', to_id: 'a', relationship_type: 'new' },
    ]);
    expect(merged[0]).toBe(primary[0]);
  });

  it('dedupes a legacy edge whose relationship_type matches a primary edge type', () => {
    const merged = mergeKnowledgeRelationships(
      [{ from_id: 'a', to_id: 'b', relationship_type: 'rel' }],
      [{ from_id: 'a', to_id: 'b', type: 'rel', weight: 9 }],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].relationship_type).toBe('rel');
    expect(merged[0].weight).toBeUndefined();
  });
});

describe('dual-read legacy readers', () => {
  async function seedDualReadDb(): Promise<FakeDb> {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n1',
      user_id: 'alice',
      label: 'Alpha Alpha',
      updated_at: T2,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n2',
      user_id: 'alice',
      label: 'Beta [beta]',
      updated_at: T3,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n3',
      user_id: 'bob',
      label: 'Alpha Bob',
      updated_at: T4,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n4',
      user_id: 'alice',
      label: 'Gamma',
      updated_at: T1,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n5',
      user_id: 'alice',
      label: 'a.b',
      updated_at: T5,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n6',
      user_id: 'alice',
      label: 'axb',
      updated_at: T6,
    });
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n7',
      user_id: 'alice',
      label: 'Alpha Beta',
      updated_at: T7,
    });

    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e1',
      user_id: 'alice',
      source: 'L1',
      target: 'L2',
      relationship: 'knows',
      weight: 0.5,
      confidence: 0.7,
      updated_at: T1,
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e2',
      user_id: 'alice',
      source: 'L3',
      target: 'L1',
      relationship: 'likes',
      updated_at: T2,
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'e3',
      user_id: 'alice',
      source: 'L9',
      target: 'L8',
      relationship: 'unrelated',
      updated_at: T3,
    });
    return fakeDb;
  }

  it('readLegacyKnowledgeNodes applies the scope filter, sorts by updated_at desc, limits and maps', async () => {
    const fakeDb = await seedDualReadDb();
    const db = operatorAwareDb(fakeDb);

    const nodes = await readLegacyKnowledgeNodes(db, {
      scopeFilter: { user_id: 'alice' },
      limit: 10,
      now: NOW,
    });

    expect(nodes.map((n) => n.id)).toEqual(['n2', 'n1', 'n4', 'n5', 'n6', 'n7']);
    expect(nodes.find((n) => n.id === 'n2')).toEqual(
      memoryNodeToKnowledgeNode(
        { _id: 'n2', user_id: 'alice', label: 'Beta [beta]', updated_at: T3 },
        NOW,
      ),
    );
    expect(nodes.some((n) => n.user_id === 'bob')).toBe(false);

    const limited = await readLegacyKnowledgeNodes(db, {
      scopeFilter: { user_id: 'alice' },
      limit: 2,
      now: NOW,
    });
    expect(limited.map((n) => n.id)).toEqual(['n2', 'n1']);
  });

  it('readLegacyKnowledgeNodes matches the whole query phrase against label with escaped regex', async () => {
    const fakeDb = await seedDualReadDb();
    const db = operatorAwareDb(fakeDb);

    const bracketed = await readLegacyKnowledgeNodes(db, {
      scopeFilter: { user_id: 'alice' },
      query: 'beta [beta]',
      limit: 10,
      now: NOW,
    });
    expect(bracketed.map((n) => n.id)).toEqual(['n2']);

    const dotted = await readLegacyKnowledgeNodes(db, {
      scopeFilter: { user_id: 'alice' },
      query: 'a.b',
      limit: 10,
      now: NOW,
    });
    expect(dotted.map((n) => n.id)).toEqual(['n5']);

    const phrase = await readLegacyKnowledgeNodes(db, {
      scopeFilter: { user_id: 'alice' },
      query: 'Alpha Beta',
      limit: 10,
      now: NOW,
    });
    expect(phrase.map((n) => n.id)).toEqual(['n7']);
  });

  it('readLegacyKnowledgeNodes returns [] for an empty legacy collection', async () => {
    const empty = new FakeDb();
    expect(
      await readLegacyKnowledgeNodes(operatorAwareDb(empty), {
        scopeFilter: { user_id: 'alice' },
        limit: 10,
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('readLegacyKnowledgeRelationships filters by source OR target node ids, limits, and maps', async () => {
    const fakeDb = await seedDualReadDb();
    const db = operatorAwareDb(fakeDb);

    const touched = await readLegacyKnowledgeRelationships(db, {
      scopeFilter: { user_id: 'alice' },
      nodeIds: ['L1'],
      limit: 10,
      now: NOW,
    });
    expect(touched.map((e) => e.legacy_id)).toEqual(['e1', 'e2']);
    expect(touched[0]).toEqual(
      memoryEdgeToKnowledgeRelationship(
        {
          _id: 'e1',
          user_id: 'alice',
          source: 'L1',
          target: 'L2',
          relationship: 'knows',
          weight: 0.5,
          confidence: 0.7,
          updated_at: T1,
        },
        NOW,
      ),
    );

    const targets = await readLegacyKnowledgeRelationships(db, {
      scopeFilter: { user_id: 'alice' },
      nodeIds: ['L2', 'L3'],
      limit: 10,
      now: NOW,
    });
    expect(targets.map((e) => e.legacy_id)).toEqual(['e1', 'e2']);

    const limited = await readLegacyKnowledgeRelationships(db, {
      scopeFilter: { user_id: 'alice' },
      nodeIds: ['L1'],
      limit: 1,
      now: NOW,
    });
    expect(limited.map((e) => e.legacy_id)).toEqual(['e1']);

    expect(
      await readLegacyKnowledgeRelationships(db, {
        scopeFilter: { user_id: 'alice' },
        nodeIds: [],
        limit: 10,
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('findLegacyKnowledgeNodesByIds looks legacy nodes up by _id and returns [] for empty ids', async () => {
    const fakeDb = await seedDualReadDb();
    const db = operatorAwareDb(fakeDb);

    const found = await findLegacyKnowledgeNodesByIds(db, ['n1', 'n3'], NOW);
    expect(found.map((n) => n.id)).toEqual(['n1', 'n3']);
    expect(found[0]).toEqual(
      memoryNodeToKnowledgeNode(
        { _id: 'n1', user_id: 'alice', label: 'Alpha Alpha', updated_at: T2 },
        NOW,
      ),
    );

    expect(await findLegacyKnowledgeNodesByIds(db, [], NOW)).toEqual([]);
    expect(await findLegacyKnowledgeNodesByIds(db, ['ghost'], NOW)).toEqual([]);
  });
});

describe('explore_graph dual-read end-to-end', () => {
  it('merges unmigrated legacy nodes and edges, dedupes colliding ids, and resolves legacy endpoints', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('knowledge_nodes').insertOne({
      _id: 'u1',
      id: 'n1',
      user_id: 'alice',
      type: 'concept',
      properties: { name: 'Unified One', summary: 'Native node' },
    });
    await fakeDb.collection('knowledge_relationships').insertOne({
      _id: 'ue1',
      from_id: 'L1',
      to_id: 'n1',
      relationship_type: 'derived_from',
      user_id: 'alice',
    });

    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'L1',
      user_id: 'alice',
      label: 'Legacy Link',
      updated_at: T1,
    });
    // Same id as the unified node — must be deduped, unified wins.
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'n1',
      user_id: 'alice',
      label: 'Legacy Collision',
      updated_at: T2,
    });
    // Out of scope for the caller: referenced by an edge, but the
    // missing-endpoint lookup must NOT resolve another identity's node name.
    await fakeDb.collection('memory_nodes').insertOne({
      _id: 'L2',
      user_id: 'bob',
      label: 'Legacy Target',
      updated_at: T0,
    });

    await fakeDb.collection('memory_edges').insertOne({
      _id: 'le1',
      user_id: 'alice',
      source: 'L1',
      target: 'n1',
      relationship: 'derived_from',
      updated_at: T1,
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'le2',
      user_id: 'alice',
      source: 'n1',
      target: 'L2',
      relationship: 'references',
      updated_at: T2,
    });
    await fakeDb.collection('memory_edges').insertOne({
      _id: 'le3',
      user_id: 'alice',
      source: 'L8',
      target: 'L9',
      relationship: 'disconnected',
      updated_at: T3,
    });

    h.db = operatorAwareDb(fakeDb);

    const result = await runWithCaller({ user_id: 'alice', trusted: true }, () =>
      handleExploreGraph({}),
    );

    expect(h.scopeCalls).toEqual(['alice']);
    expect(result).toEqual([
      {
        type: 'text',
        text: '## Knowledge Graph\n'
          + '**Nodes:** 2 | **Edges:** 2\n'
          + '\n'
          + '### Nodes\n'
          + '- **Unified One** [concept] — Native node\n'
          + '- **Legacy Link** [entity]\n'
          + '\n'
          + '### Relationships\n'
          + '- Legacy Link —[derived_from]→ Unified One\n'
          + '- Unified One —[references]→ L2',
      },
    ]);
    expect(result[0].text).not.toContain('Legacy Collision');
    expect(result[0].text).not.toContain('Legacy Target');
    expect(result[0].text).not.toContain('disconnected');
  });

  it('renders unchanged output when legacy collections are empty', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('knowledge_nodes').insertOne({
      _id: 'u1',
      id: 'n1',
      user_id: 'alice',
      type: 'concept',
      properties: { name: 'Unified One' },
    });
    h.db = operatorAwareDb(fakeDb);

    const result = await runWithCaller({ user_id: 'alice', trusted: true }, () =>
      handleExploreGraph({}),
    );

    expect(result).toEqual([
      {
        type: 'text',
        text: '## Knowledge Graph\n'
          + '**Nodes:** 1 | **Edges:** 0\n'
          + '\n'
          + '### Nodes\n'
          + '- **Unified One** [concept]\n'
          + '\n'
          + '### Relationships\n'
          + '*None*',
      },
    ]);
  });
});
