/**
 * Unit tests: scope + salience data backfill migrations (F6.4).
 *
 * Covers:
 *  - registration of both migrations by id (scope: no reverse hook; salience:
 *    reverse hook) and the exact declared collection order;
 *  - scope-data-backfill:
 *      * absent memory_scope setting -> no settings doc created, attributed docs skipped;
 *      * settings normalisation (mode, shared_id, hybrid_visible_user_ids) + snapshot;
 *      * shared mode fills DEFAULT_SHARED_ID when shared_id is missing;
 *      * already-normalised settings skipped without a snapshot;
 *      * settings without _id counted as a conflict, untouched;
 *      * unscoped docs in declared collections attributed to DEFAULT_USER_ID,
 *        attributed docs untouched, doc without _id -> conflict, non-declared
 *        personal collections untouched, per-collection details, report totals;
 *      * dry-run: same report, no writes, no snapshots, no ledger;
 *      * apply then reverse: framework snapshots restore the ORIGINAL settings
 *        doc and remove the stamped user_id again, ledger + snapshots cleaned;
 *  - salience-input-backfill:
 *      * one numeric trace-ready row per episodic event (newest 100 per
 *        identity), created_at = event time ISO, no event text copied;
 *      * events without a usable user_id -> conflicts, never persisted;
 *      * >100 events for one identity -> newest 100 selected, oldest 3 skipped
 *        and counted as truncated;
 *      * idempotency (ledger skip);
 *      * dry-run (same counts, no rows, no ledger);
 *      * reverse deletes exactly the inserted rows, leaves episodic_events and
 *        pre-existing salience_inputs rows untouched, second reverse not-applied.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  DATA_MIGRATIONS_COLLECTION,
  MIGRATION_SNAPSHOTS_COLLECTION,
  clearRegisteredDataMigrations,
  listRegisteredDataMigrations,
  runRegisteredDataMigrations,
  reverseRegisteredDataMigration,
} from '../../src/kernel/bootstrap/data-migrations.js';
import { DEFAULT_SHARED_ID, DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';
import {
  SCOPE_BACKFILL_COLLECTIONS,
  SCOPE_DATA_MIGRATION_ID,
  registerScopeDataMigration,
  scopeDataBackfillMigration,
} from '../../src/services/memory/scope-data-migration.js';
import {
  SALIENCE_DATA_MIGRATION_ID,
  registerSalienceDataMigration,
  salienceDataBackfillMigration,
} from '../../src/services/processing/salience-data-migration.js';
import {
  MAX_TRACE_READY_INPUTS,
  SALIENCE_INPUT_COLLECTION,
} from '../../src/services/processing/salience-service.js';

const NOW = new Date('2026-12-25T10:00:00.000Z');

const T_A1 = '2026-12-01T00:00:00.000Z';
const T_A2 = '2026-12-10T00:00:00.000Z';
const T_A3 = '2026-12-20T00:00:00.000Z';
const T_B1 = '2026-12-21T00:00:00.000Z';

const EMPTY_STATS = { scanned: 0, migrated: 0, skipped: 0, conflicts: 0 };

function emptyCollectionsDetails(): Record<string, typeof EMPTY_STATS> {
  const out: Record<string, typeof EMPTY_STATS> = {};
  for (const name of SCOPE_BACKFILL_COLLECTIONS) out[name] = { ...EMPTY_STATS };
  return out;
}

let savedKatraUserId: string | undefined;
let savedDisableFlag: string | undefined;

beforeEach(() => {
  clearRegisteredDataMigrations();
  savedKatraUserId = process.env.KATRA_USER_ID;
  savedDisableFlag = process.env.KATRA_DISABLE_DATA_MIGRATIONS;
  delete process.env.KATRA_DISABLE_DATA_MIGRATIONS;
});

afterEach(() => {
  clearRegisteredDataMigrations();
  if (savedKatraUserId === undefined) delete process.env.KATRA_USER_ID;
  else process.env.KATRA_USER_ID = savedKatraUserId;
  if (savedDisableFlag === undefined) delete process.env.KATRA_DISABLE_DATA_MIGRATIONS;
  else process.env.KATRA_DISABLE_DATA_MIGRATIONS = savedDisableFlag;
  vi.restoreAllMocks();
});

describe('registration', () => {
  it('registers the scope migration once by id, with no reverse hook, and declares the collections in order', () => {
    registerScopeDataMigration();
    registerScopeDataMigration();

    expect(listRegisteredDataMigrations()).toEqual([SCOPE_DATA_MIGRATION_ID]);
    expect(scopeDataBackfillMigration.id).toBe(SCOPE_DATA_MIGRATION_ID);
    expect(typeof scopeDataBackfillMigration.run).toBe('function');
    expect(scopeDataBackfillMigration.reverse).toBeUndefined();
    expect(SCOPE_BACKFILL_COLLECTIONS).toEqual([
      'episodic_events',
      'semantic_facts',
      'knowledge_nodes',
      'knowledge_relationships',
      'memory_nodes',
      'memory_edges',
      'memory_missions',
      'asset_metadata',
      'working_memory_sessions',
      'working_memory',
    ]);
  });

  it('registers the salience migration once by id with a reverse hook', () => {
    registerSalienceDataMigration();
    registerSalienceDataMigration();

    expect(listRegisteredDataMigrations()).toEqual([SALIENCE_DATA_MIGRATION_ID]);
    expect(salienceDataBackfillMigration.id).toBe(SALIENCE_DATA_MIGRATION_ID);
    expect(typeof salienceDataBackfillMigration.run).toBe('function');
    expect(typeof salienceDataBackfillMigration.reverse).toBe('function');
  });
});

describe('scope-data-backfill migration', () => {
  it('absent memory_scope setting: creates no settings doc and counts attributed docs as skipped', async () => {
    const fakeDb = new FakeDb();
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e1', user_id: 'alice', content: 'a' });
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e2', user_id: 'bob', content: 'b' });
    await fakeDb
      .collection('semantic_facts')
      .insertOne({ _id: 'f1', user_id: 'alice', claim: 'c' });
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.ran).toEqual([SCOPE_DATA_MIGRATION_ID]);
    expect(result.failed).toEqual([]);
    expect(result.entries).toEqual([
      {
        id: SCOPE_DATA_MIGRATION_ID,
        status: 'applied',
        report: {
          scanned: 3,
          migrated: 0,
          skipped: 3,
          conflicts: 0,
          details: {
            settings: { present: false, changed: false },
            collections: {
              ...emptyCollectionsDetails(),
              episodic_events: { scanned: 2, migrated: 0, skipped: 2, conflicts: 0 },
              semantic_facts: { scanned: 1, migrated: 0, skipped: 1, conflicts: 0 },
            },
          },
        },
      },
    ]);

    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toBeNull();
    expect(fakeDb.collection('system_settings').docs).toHaveLength(0);
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
    expect(fakeDb.collection('episodic_events').docs.map((d) => d.user_id)).toEqual(['alice', 'bob']);
  });

  it('normalises invalid memory_scope fields and snapshots the original document', async () => {
    const fakeDb = new FakeDb();
    const original = {
      _id: 'scope-1',
      key: 'memory_scope',
      mode: 'bogus',
      shared_id: '',
      hybrid_visible_user_ids: ['a', 'a', '', 3],
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    await fakeDb.collection('system_settings').insertOne(original);
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries).toEqual([
      {
        id: SCOPE_DATA_MIGRATION_ID,
        status: 'applied',
        report: {
          scanned: 1,
          migrated: 1,
          skipped: 0,
          conflicts: 0,
          details: {
            settings: { present: true, changed: true },
            collections: emptyCollectionsDetails(),
          },
        },
      },
    ]);

    const settings = await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' });
    expect(settings).toEqual({
      _id: 'scope-1',
      key: 'memory_scope',
      mode: 'personal',
      shared_id: null,
      hybrid_visible_user_ids: ['a'],
      updated_at: '2026-01-01T00:00:00.000Z',
    });

    const snapshot = await fakeDb
      .collection(MIGRATION_SNAPSHOTS_COLLECTION)
      .findOne({ _id: `${SCOPE_DATA_MIGRATION_ID}:system_settings:scope-1` });
    expect(snapshot).toMatchObject({
      migration_id: SCOPE_DATA_MIGRATION_ID,
      collection: 'system_settings',
      doc_id: 'scope-1',
      doc: original,
    });
  });

  it('fills shared_id with DEFAULT_SHARED_ID when mode is shared and shared_id is missing', async () => {
    const fakeDb = new FakeDb();
    await fakeDb
      .collection('system_settings')
      .insertOne({ _id: 'scope-shared', key: 'memory_scope', mode: 'shared' });
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries[0].report).toMatchObject({
      scanned: 1,
      migrated: 1,
      skipped: 0,
      conflicts: 0,
      details: { settings: { present: true, changed: true } },
    });

    const settings = await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' });
    expect(settings).toEqual({
      _id: 'scope-shared',
      key: 'memory_scope',
      mode: 'shared',
      shared_id: DEFAULT_SHARED_ID,
      hybrid_visible_user_ids: [],
    });
  });

  it('skips an already-normalised setting without writing a snapshot', async () => {
    const fakeDb = new FakeDb();
    const normal = {
      _id: 'scope-ok',
      key: 'memory_scope',
      mode: 'hybrid',
      shared_id: 'team-x',
      hybrid_visible_user_ids: ['alice', 'bob'],
    };
    await fakeDb.collection('system_settings').insertOne(normal);
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries[0].report).toMatchObject({
      scanned: 1,
      migrated: 0,
      skipped: 1,
      conflicts: 0,
      details: {
        settings: { present: true, changed: false },
        collections: emptyCollectionsDetails(),
      },
    });
    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toEqual(
      normal,
    );
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
  });

  it('counts a memory_scope setting without _id as a conflict and leaves it untouched', async () => {
    const fakeDb = new FakeDb();
    await fakeDb
      .collection('system_settings')
      .insertOne({ key: 'memory_scope', mode: 'bogus', shared_id: '' });
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries[0].report).toEqual({
      scanned: 1,
      migrated: 0,
      skipped: 0,
      conflicts: 1,
      details: {
        settings: { present: true, changed: true },
        collections: emptyCollectionsDetails(),
      },
    });
    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toEqual({
      key: 'memory_scope',
      mode: 'bogus',
      shared_id: '',
    });
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
  });

  it('attributes unscoped docs in declared collections, skips attributed docs, flags missing _id, and leaves non-declared personal collections untouched', async () => {
    const fakeDb = new FakeDb();
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e_missing', content: 'no user' });
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e_owned', user_id: 'alice', content: 'owned' });
    await fakeDb
      .collection('episodic_events')
      .insertOne({ content: 'no id and no user' });
    await fakeDb.collection('knowledge_nodes').insertOne({ _id: 'n_missing', label: 'node' });
    await fakeDb
      .collection('knowledge_nodes')
      .insertOne({ _id: 'n_blank', user_id: '   ', label: 'blank user' });
    await fakeDb.collection('memory_nodes').insertOne({ _id: 'm_owned', user_id: 'alice' });
    // Personal collections NOT in SCOPE_BACKFILL_COLLECTIONS must stay untouched.
    await fakeDb
      .collection('salience_inputs')
      .insertOne({ _id: 'p_missing', kind: 'salience_input' });
    await fakeDb
      .collection('agent_beliefs')
      .insertOne({ _id: 'b_missing', entity_name: 'x', proposition: 'y' });
    registerScopeDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const report = result.entries[0].report!;

    expect(report).toEqual({
      scanned: 6,
      migrated: 3,
      skipped: 2,
      conflicts: 1,
      details: {
        settings: { present: false, changed: false },
        collections: {
          ...emptyCollectionsDetails(),
          episodic_events: { scanned: 3, migrated: 1, skipped: 1, conflicts: 1 },
          knowledge_nodes: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
          memory_nodes: { scanned: 1, migrated: 0, skipped: 1, conflicts: 0 },
        },
      },
    });
    expect(report.scanned).toBe(report.migrated + report.skipped + report.conflicts);
    expect(Object.keys((report.details as any).collections)).toEqual([...SCOPE_BACKFILL_COLLECTIONS]);
    expect((report.details as any).collections.working_memory).toEqual(EMPTY_STATS);

    const events = fakeDb.collection('episodic_events').docs;
    expect(events.find((d) => d._id === 'e_missing')).toEqual({
      _id: 'e_missing',
      content: 'no user',
      user_id: DEFAULT_USER_ID,
    });
    expect(events.find((d) => d._id === 'e_owned')).toEqual({
      _id: 'e_owned',
      user_id: 'alice',
      content: 'owned',
    });
    const noId = events.find((d) => d._id === undefined)!;
    expect(noId).toEqual({ content: 'no id and no user' });
    expect(Object.prototype.hasOwnProperty.call(noId, 'user_id')).toBe(false);

    const nodes = fakeDb.collection('knowledge_nodes').docs;
    expect(nodes.map((d) => d.user_id)).toEqual([DEFAULT_USER_ID, DEFAULT_USER_ID]);
    expect(nodes[0].label).toBe('node');

    // Only user_id is stamped — never shared_id.
    for (const doc of [...events, ...nodes]) {
      expect(Object.prototype.hasOwnProperty.call(doc, 'shared_id')).toBe(false);
    }

    // Non-declared personal collections are untouched and never snapshotted.
    expect(fakeDb.collection('salience_inputs').docs).toEqual([
      { _id: 'p_missing', kind: 'salience_input' },
    ]);
    expect(fakeDb.collection('agent_beliefs').docs).toEqual([
      { _id: 'b_missing', entity_name: 'x', proposition: 'y' },
    ]);

    const snapshotIds = fakeDb
      .collection(MIGRATION_SNAPSHOTS_COLLECTION)
      .docs.map((s) => s._id)
      .sort();
    expect(snapshotIds).toEqual([
      `${SCOPE_DATA_MIGRATION_ID}:episodic_events:e_missing`,
      `${SCOPE_DATA_MIGRATION_ID}:knowledge_nodes:n_blank`,
      `${SCOPE_DATA_MIGRATION_ID}:knowledge_nodes:n_missing`,
    ]);
  });

  it('dry-run computes the same report but performs no writes, snapshots or ledger entry', async () => {
    const fakeDb = new FakeDb();
    const settingsDoc = { _id: 'scope-dry', key: 'memory_scope', mode: 'bogus', shared_id: '' };
    await fakeDb.collection('system_settings').insertOne(settingsDoc);
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e_missing', content: 'no user' });
    await fakeDb.collection('episodic_events').insertOne({ _id: 'e_owned', user_id: 'alice' });
    registerScopeDataMigration();

    const dry = await runRegisteredDataMigrations(fakeDb.asDb(), { dryRun: true, now: NOW });

    expect(dry.ran).toEqual([SCOPE_DATA_MIGRATION_ID]);
    expect(dry.entries).toEqual([
      {
        id: SCOPE_DATA_MIGRATION_ID,
        status: 'dry-run',
        report: {
          scanned: 3,
          migrated: 2,
          skipped: 1,
          conflicts: 0,
          details: {
            settings: { present: true, changed: true },
            collections: {
              ...emptyCollectionsDetails(),
              episodic_events: { scanned: 2, migrated: 1, skipped: 1, conflicts: 0 },
            },
          },
        },
      },
    ]);

    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toEqual(
      settingsDoc,
    );
    expect(await fakeDb.collection('episodic_events').findOne({ _id: 'e_missing' })).toEqual({
      _id: 'e_missing',
      content: 'no user',
    });
    expect(
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: SCOPE_DATA_MIGRATION_ID }),
    ).toBeNull();
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
  });

  it('apply then reverse restores the original settings doc and unattributed docs via framework snapshots', async () => {
    const fakeDb = new FakeDb();
    const originalSettings = {
      _id: 'scope-orig',
      key: 'memory_scope',
      mode: 'bogus',
      shared_id: '',
      hybrid_visible_user_ids: ['a', 'a', '', 3],
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    await fakeDb.collection('system_settings').insertOne(originalSettings);
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e_missing', content: 'no user' });
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'e_owned', user_id: 'alice', content: 'owned' });
    await fakeDb.collection('knowledge_nodes').insertOne({ _id: 'n_missing', label: 'node' });
    registerScopeDataMigration();

    const applied = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(applied.entries[0].report).toMatchObject({
      scanned: 4,
      migrated: 3,
      skipped: 1,
      conflicts: 0,
      details: { settings: { present: true, changed: true } },
    });

    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toEqual({
      _id: 'scope-orig',
      key: 'memory_scope',
      mode: 'personal',
      shared_id: null,
      hybrid_visible_user_ids: ['a'],
      updated_at: '2026-01-01T00:00:00.000Z',
    });
    expect(
      (await fakeDb.collection('episodic_events').findOne({ _id: 'e_missing' }))?.user_id,
    ).toBe(DEFAULT_USER_ID);
    expect(
      (await fakeDb.collection('knowledge_nodes').findOne({ _id: 'n_missing' }))?.user_id,
    ).toBe(DEFAULT_USER_ID);
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(3);
    expect(
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: SCOPE_DATA_MIGRATION_ID }),
    ).not.toBeNull();

    const reversed = await reverseRegisteredDataMigration(fakeDb.asDb(), SCOPE_DATA_MIGRATION_ID);
    expect(reversed).toEqual({
      id: SCOPE_DATA_MIGRATION_ID,
      status: 'reverted',
      snapshotsRestored: 3,
    });
    expect(reversed.report).toBeUndefined();

    // Original content restored verbatim (no reverse hook — snapshots only).
    expect(await fakeDb.collection('system_settings').findOne({ key: 'memory_scope' })).toEqual(
      originalSettings,
    );
    const eMissing = await fakeDb.collection('episodic_events').findOne({ _id: 'e_missing' });
    expect(eMissing).toEqual({ _id: 'e_missing', content: 'no user' });
    expect(Object.prototype.hasOwnProperty.call(eMissing, 'user_id')).toBe(false);
    const nMissing = await fakeDb.collection('knowledge_nodes').findOne({ _id: 'n_missing' });
    expect(nMissing).toEqual({ _id: 'n_missing', label: 'node' });
    expect(Object.prototype.hasOwnProperty.call(nMissing, 'user_id')).toBe(false);

    // Untouched attributed doc unchanged.
    expect(await fakeDb.collection('episodic_events').findOne({ _id: 'e_owned' })).toEqual({
      _id: 'e_owned',
      user_id: 'alice',
      content: 'owned',
    });
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
    expect(
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: SCOPE_DATA_MIGRATION_ID }),
    ).toBeNull();
  });
});

describe('salience-input-backfill migration', () => {
  async function seedFourEvents(fakeDb: FakeDb): Promise<void> {
    const events = [
      {
        _id: 'a1',
        user_id: 'alice',
        content: 'secret alice one',
        timestamp: T_A1,
        metadata: {},
      },
      {
        _id: 'a2',
        user_id: 'alice',
        content: 'secret alice two',
        timestamp: T_A2,
        metadata: { emotional_tags: { arousal: 0.9, valence: 0.8 } },
      },
      {
        _id: 'a3',
        user_id: 'alice',
        content: 'secret alice three',
        timestamp: T_A3,
        metadata: { emotional_tags: { arousal: 0.3, valence: -0.4 } },
      },
      {
        _id: 'b1',
        user_id: 'bob',
        content: 'secret bob one',
        timestamp: T_B1,
        metadata: { emotional_tags: { arousal: 0.7, valence: 0.5 } },
      },
    ];
    for (const event of events) {
      await fakeDb.collection('episodic_events').insertOne(event);
    }
  }

  it('persists one numeric trace-ready row per episodic event with created_at = event time ISO, copying no event text', async () => {
    const fakeDb = new FakeDb();
    await seedFourEvents(fakeDb);
    registerSalienceDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.ran).toEqual([SALIENCE_DATA_MIGRATION_ID]);
    expect(result.failed).toEqual([]);
    const report = result.entries[0].report!;
    expect(report).toMatchObject({ scanned: 4, migrated: 4, skipped: 0, conflicts: 0 });
    expect(report.details!.users).toBe(2);
    expect(report.details!.truncated).toBe(0);
    const insertedIds = report.details!.inserted_ids as string[];
    expect(insertedIds).toHaveLength(4);
    expect(new Set(insertedIds).size).toBe(4);

    const rows = fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs;
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.input_id).sort()).toEqual([...insertedIds].sort());

    for (const row of rows) {
      expect(row.kind).toBe('salience_input');
      expect(typeof row.score).toBe('number');
      expect(['high', 'medium', 'low']).toContain(row.tier);
      expect(
        Object.values(row.signals as Record<string, number>).every((v) => typeof v === 'number'),
      ).toBe(true);
      expect(
        Object.values(row.weights as Record<string, number>).every((v) => typeof v === 'number'),
      ).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(row, 'shared_id')).toBe(false);
      for (const field of ['content', 'statement', 'text', 'metadata']) {
        expect(Object.prototype.hasOwnProperty.call(row, field)).toBe(false);
      }
      expect(JSON.stringify(row)).not.toMatch(/secret alice|secret bob/);
    }

    const aliceRows = rows.filter((r) => r.user_id === 'alice');
    const bobRows = rows.filter((r) => r.user_id === 'bob');
    expect(aliceRows).toHaveLength(3);
    expect(bobRows).toHaveLength(1);
    expect(aliceRows.map((r) => r.created_at).sort()).toEqual([T_A1, T_A2, T_A3].sort());
    expect(bobRows[0].created_at).toBe(T_B1);

    const ordered = [...rows].sort((a, b) =>
      String(a.created_at).localeCompare(String(b.created_at)),
    );
    expect(ordered.map((r) => r.created_at)).toEqual([T_A1, T_A2, T_A3, T_B1]);
  });

  it('counts events without a usable user_id as conflicts and never persists them', async () => {
    const fakeDb = new FakeDb();
    const noUserIdCount = 2;
    await fakeDb.collection('episodic_events').insertOne({
      _id: 'ok',
      user_id: 'alice',
      content: 'valid',
      timestamp: T_A1,
    });
    await fakeDb.collection('episodic_events').insertOne({
      _id: 'orphan',
      content: 'no identity',
      timestamp: T_A2,
    });
    await fakeDb.collection('episodic_events').insertOne({
      _id: 'blank',
      user_id: '   ',
      content: 'blank identity',
      timestamp: T_A3,
    });
    registerSalienceDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const report = result.entries[0].report!;

    expect(report).toMatchObject({ scanned: 1, migrated: 1, skipped: 0, conflicts: noUserIdCount });
    expect(report.details!.users).toBe(1);
    expect(report.details!.inserted_ids).toHaveLength(1);
    expect(report.details!.truncated).toBe(0);
    // selected(scanned) + beyondRing(skipped) + noUserId = total episodic_events docs.
    expect(report.scanned + report.skipped + noUserIdCount).toBe(
      fakeDb.collection('episodic_events').docs.length,
    );

    const rows = fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs;
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe('alice');
  });

  it('selects the newest MAX_TRACE_READY_INPUTS events per identity and counts the rest as skipped/truncated', async () => {
    const fakeDb = new FakeDb();
    const base = Date.UTC(2026, 5, 1, 0, 0, 0);
    const timestamps: string[] = [];
    for (let i = 0; i < MAX_TRACE_READY_INPUTS + 3; i++) {
      const iso = new Date(base + i * 60_000).toISOString();
      timestamps.push(iso);
      await fakeDb
        .collection('episodic_events')
        .insertOne({ _id: `ev_${i}`, user_id: 'alice', content: `event ${i}`, timestamp: iso });
    }
    registerSalienceDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const report = result.entries[0].report!;

    expect(report).toMatchObject({
      scanned: MAX_TRACE_READY_INPUTS,
      migrated: MAX_TRACE_READY_INPUTS,
      skipped: 3,
      conflicts: 0,
    });
    expect(report.details!.truncated).toBe(3);
    expect(report.details!.users).toBe(1);
    expect(report.details!.inserted_ids).toHaveLength(MAX_TRACE_READY_INPUTS);

    const rows = fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs;
    expect(rows).toHaveLength(MAX_TRACE_READY_INPUTS);
    const createdAts = new Set(rows.map((r) => r.created_at));
    // The three oldest timestamps are the skipped ones; the ring starts at index 3.
    expect(createdAts.has(timestamps[0])).toBe(false);
    expect(createdAts.has(timestamps[1])).toBe(false);
    expect(createdAts.has(timestamps[2])).toBe(false);
    expect(createdAts.has(timestamps[3])).toBe(true);
    expect(createdAts.has(timestamps[timestamps.length - 1])).toBe(true);
  });

  it('is idempotent: a second run is skipped by the ledger and writes no new rows', async () => {
    const fakeDb = new FakeDb();
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'a1', user_id: 'alice', timestamp: T_A1 });
    registerSalienceDataMigration();

    const first = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(first.ran).toEqual([SALIENCE_DATA_MIGRATION_ID]);
    expect(fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs).toHaveLength(1);

    const second = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual([SALIENCE_DATA_MIGRATION_ID]);
    expect(second.entries).toEqual([{ id: SALIENCE_DATA_MIGRATION_ID, status: 'skipped' }]);
    expect(fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs).toHaveLength(1);

    const ledgerRow = await fakeDb
      .collection(DATA_MIGRATIONS_COLLECTION)
      .findOne({ _id: SALIENCE_DATA_MIGRATION_ID });
    expect(ledgerRow?.report).toEqual(first.entries[0].report);
  });

  it('dry-run computes the same counts, writes no salience_inputs rows and no ledger', async () => {
    const fakeDb = new FakeDb();
    await seedFourEvents(fakeDb);
    await fakeDb
      .collection('episodic_events')
      .insertOne({ _id: 'orphan', content: 'no identity', timestamp: T_A2 });
    registerSalienceDataMigration();

    const dry = await runRegisteredDataMigrations(fakeDb.asDb(), { dryRun: true, now: NOW });

    expect(dry.ran).toEqual([SALIENCE_DATA_MIGRATION_ID]);
    expect(dry.entries[0].status).toBe('dry-run');
    expect(dry.entries[0].report).toMatchObject({
      scanned: 4,
      migrated: 4,
      skipped: 0,
      conflicts: 1,
    });
    expect(dry.entries[0].report!.details).toMatchObject({
      users: 2,
      truncated: 0,
      inserted_ids: [],
    });

    expect(fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs).toHaveLength(0);
    expect(
      await fakeDb
        .collection(DATA_MIGRATIONS_COLLECTION)
        .findOne({ _id: SALIENCE_DATA_MIGRATION_ID }),
    ).toBeNull();
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
  });

  it('reverse deletes exactly the inserted rows, leaves episodic_events and pre-existing rows untouched, and second reverse is not-applied', async () => {
    const fakeDb = new FakeDb();
    await seedFourEvents(fakeDb);
    const eventsBefore = structuredClone(fakeDb.collection('episodic_events').docs);
    await fakeDb.collection(SALIENCE_INPUT_COLLECTION).insertOne({
      _id: 'pre_existing',
      input_id: 'sal_pre_existing',
      user_id: 'carol',
      kind: 'salience_input',
    });
    registerSalienceDataMigration();

    const applied = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(applied.entries[0].status).toBe('applied');
    expect(fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs).toHaveLength(5);

    const reversed = await reverseRegisteredDataMigration(fakeDb.asDb(), SALIENCE_DATA_MIGRATION_ID);

    expect(reversed).toEqual({
      id: SALIENCE_DATA_MIGRATION_ID,
      status: 'reverted',
      snapshotsRestored: 0,
      report: { scanned: 4, migrated: 4, skipped: 0, conflicts: 0 },
    });

    const rows = fakeDb.collection(SALIENCE_INPUT_COLLECTION).docs;
    expect(rows).toHaveLength(1);
    expect(rows[0].input_id).toBe('sal_pre_existing');
    expect(fakeDb.collection('episodic_events').docs).toEqual(eventsBefore);
    expect(
      await fakeDb
        .collection(DATA_MIGRATIONS_COLLECTION)
        .findOne({ _id: SALIENCE_DATA_MIGRATION_ID }),
    ).toBeNull();

    const second = await reverseRegisteredDataMigration(fakeDb.asDb(), SALIENCE_DATA_MIGRATION_ID);
    expect(second).toEqual({
      id: SALIENCE_DATA_MIGRATION_ID,
      status: 'not-applied',
      snapshotsRestored: 0,
    });
  });
});
