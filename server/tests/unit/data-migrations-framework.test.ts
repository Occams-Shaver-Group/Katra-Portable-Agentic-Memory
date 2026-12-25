/**
 * Unit tests: Kernel data-migration framework (F6.1)
 *
 * Covers the registry, the ledger (apply-once idempotency), `only` filtering,
 * dry-run, per-migration failure isolation, rollback snapshots, reverse,
 * the kill switch, and the boot wiring in `runDatabaseMigrations`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { FakeDb } from '../helpers/fake-mongo.js';
import * as kernelMigrations from '../../src/kernel/bootstrap/migrations.js';
import * as kernelIndexManagement from '../../src/kernel/bootstrap/index-management.js';
import { clearRegisteredIndexProviders } from '../../src/kernel/bootstrap/index-bootstrap.js';
import {
  DATA_MIGRATIONS_COLLECTION,
  MIGRATION_SNAPSHOTS_COLLECTION,
  registerDataMigration,
  listRegisteredDataMigrations,
  clearRegisteredDataMigrations,
  runRegisteredDataMigrations,
  reverseRegisteredDataMigration,
  type DataMigrationContext,
  type MigrationReport,
} from '../../src/kernel/bootstrap/data-migrations.js';

function makeReport(overrides: Partial<MigrationReport> = {}): MigrationReport {
  return { scanned: 0, migrated: 0, skipped: 0, conflicts: 0, ...overrides };
}

describe('data-migration registry', () => {
  beforeEach(() => clearRegisteredDataMigrations());
  afterEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps insertion order and lists registered ids', () => {
    registerDataMigration({
      id: 'beta',
      description: 'beta',
      run: async () => makeReport(),
    });
    registerDataMigration({
      id: 'alpha',
      description: 'alpha',
      run: async () => makeReport(),
    });
    registerDataMigration({
      id: 'gamma',
      description: 'gamma',
      run: async () => makeReport(),
    });

    expect(listRegisteredDataMigrations()).toEqual(['beta', 'alpha', 'gamma']);
  });

  it('replaces a duplicate id in place without changing its position', async () => {
    const db = new FakeDb();
    const calls: string[] = [];

    registerDataMigration({
      id: 'first',
      description: 'first v1',
      run: async () => {
        calls.push('first-v1');
        return makeReport();
      },
    });
    registerDataMigration({
      id: 'second',
      description: 'second',
      run: async () => {
        calls.push('second');
        return makeReport();
      },
    });
    registerDataMigration({
      id: 'first',
      description: 'first v2',
      run: async () => {
        calls.push('first-v2');
        return makeReport();
      },
    });

    expect(listRegisteredDataMigrations()).toEqual(['first', 'second']);

    const result = await runRegisteredDataMigrations(db.asDb());
    expect(result.ran).toEqual(['first', 'second']);
    expect(calls).toEqual(['first-v2', 'second']);
  });

  it('clearRegisteredDataMigrations empties the registry', async () => {
    registerDataMigration({ id: 'a', description: 'a', run: async () => makeReport() });

    clearRegisteredDataMigrations();

    expect(listRegisteredDataMigrations()).toEqual([]);
    const db = new FakeDb();
    const result = await runRegisteredDataMigrations(db.asDb());
    expect(result).toEqual({ ran: [], skipped: [], failed: [], entries: [] });
    expect(db.collections.size).toBe(0);
  });
});

describe('apply + ledger', () => {
  beforeEach(() => clearRegisteredDataMigrations());
  afterEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs a migration with {db, dryRun:false, now}, stores the report and writes the ledger row', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const now = new Date('2026-12-25T10:00:00Z');
    const report = makeReport({
      scanned: 5,
      migrated: 3,
      skipped: 1,
      conflicts: 1,
      details: { source: 'backfill' },
    });
    let seenCtx: DataMigrationContext | undefined;

    registerDataMigration({
      id: 'backfill-v1',
      description: 'backfill something',
      run: async (ctx) => {
        seenCtx = ctx;
        return report;
      },
    });

    const result = await runRegisteredDataMigrations(asDb, { now });

    expect(seenCtx).toBeDefined();
    expect(seenCtx!.db).toBe(asDb);
    expect(seenCtx!.dryRun).toBe(false);
    expect(seenCtx!.now).toBe(now);
    expect(typeof seenCtx!.snapshot).toBe('function');

    expect(result).toEqual({
      ran: ['backfill-v1'],
      skipped: [],
      failed: [],
      entries: [{ id: 'backfill-v1', status: 'applied', report }],
    });

    const ledgerRow = await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'backfill-v1' });
    expect(ledgerRow).toEqual({
      _id: 'backfill-v1',
      applied_at: now,
      report,
    });
  });

  it('skips migrations already present in the ledger (applied at most once)', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    let runCount = 0;
    const report = makeReport({ scanned: 2, migrated: 2 });

    registerDataMigration({
      id: 'once',
      description: 'run once',
      run: async () => {
        runCount++;
        return report;
      },
    });

    const first = await runRegisteredDataMigrations(asDb);
    expect(first.ran).toEqual(['once']);
    expect(runCount).toBe(1);

    const second = await runRegisteredDataMigrations(asDb);
    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual(['once']);
    expect(second.failed).toEqual([]);
    expect(second.entries).toEqual([{ id: 'once', status: 'skipped' }]);
    expect(runCount).toBe(1);

    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).countDocuments()).toBe(1);
  });

  it('only restricts the candidate set and ignores unknown ids', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const calls: string[] = [];

    for (const id of ['a', 'b', 'c']) {
      registerDataMigration({
        id,
        description: id,
        run: async () => {
          calls.push(id);
          return makeReport();
        },
      });
    }

    const result = await runRegisteredDataMigrations(asDb, { only: ['b', 'ghost'] });

    expect(calls).toEqual(['b']);
    expect(result.ran).toEqual(['b']);
    expect(result.skipped).toEqual([]);
    expect(result.entries).toEqual([
      { id: 'b', status: 'applied', report: makeReport() },
    ]);

    const ledger = db.collection(DATA_MIGRATIONS_COLLECTION);
    expect(await ledger.findOne({ _id: 'a' })).toBeNull();
    expect(await ledger.findOne({ _id: 'b' })).not.toBeNull();
    expect(await ledger.findOne({ _id: 'c' })).toBeNull();

    const rest = await runRegisteredDataMigrations(asDb);
    expect(rest.ran).toEqual(['a', 'c']);
    expect(rest.skipped).toEqual(['b']);
    expect(calls).toEqual(['b', 'a', 'c']);
  });

  it('dry-run runs the migration but writes no ledger row and no snapshot', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const report = makeReport({ scanned: 1, migrated: 1 });
    const seenDryRun: boolean[] = [];

    registerDataMigration({
      id: 'preview',
      description: 'preview',
      run: async (ctx) => {
        seenDryRun.push(ctx.dryRun);
        await ctx.snapshot('things', { _id: 't1', value: 'original' });
        return report;
      },
    });

    const dry = await runRegisteredDataMigrations(asDb, { dryRun: true });

    expect(seenDryRun).toEqual([true]);
    expect(dry.ran).toEqual(['preview']);
    expect(dry.skipped).toEqual([]);
    expect(dry.failed).toEqual([]);
    expect(dry.entries).toEqual([{ id: 'preview', status: 'dry-run', report }]);
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'preview' })).toBeNull();
    expect(await db.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);

    const applied = await runRegisteredDataMigrations(asDb);

    expect(seenDryRun).toEqual([true, false]);
    expect(applied.ran).toEqual(['preview']);
    expect(applied.entries[0].status).toBe('applied');
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'preview' })).not.toBeNull();
  });

  it('catches a throwing migration, records it, writes no ledger row, and continues', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const calls: string[] = [];

    registerDataMigration({
      id: 'before',
      description: 'before',
      run: async () => {
        calls.push('before');
        return makeReport({ migrated: 1 });
      },
    });
    registerDataMigration({
      id: 'broken',
      description: 'broken',
      run: async () => {
        calls.push('broken');
        throw new Error('migration exploded');
      },
    });
    registerDataMigration({
      id: 'after',
      description: 'after',
      run: async () => {
        calls.push('after');
        return makeReport({ migrated: 1 });
      },
    });

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let first: Awaited<ReturnType<typeof runRegisteredDataMigrations>>;
    try {
      first = await runRegisteredDataMigrations(asDb);
    } finally {
      quiet.mockRestore();
    }

    expect(calls).toEqual(['before', 'broken', 'after']);
    expect(first!.ran).toEqual(['before', 'after']);
    expect(first!.failed).toEqual([{ id: 'broken', error: 'migration exploded' }]);
    expect(first!.entries).toEqual([
      { id: 'before', status: 'applied', report: makeReport({ migrated: 1 }) },
      { id: 'broken', status: 'failed', error: 'migration exploded' },
      { id: 'after', status: 'applied', report: makeReport({ migrated: 1 }) },
    ]);
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'broken' })).toBeNull();
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'before' })).not.toBeNull();
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'after' })).not.toBeNull();

    // A later boot retries the failed migration (its ledger row was never written).
    let attempts = 0;
    registerDataMigration({
      id: 'broken',
      description: 'broken now fixed',
      run: async () => {
        attempts++;
        return makeReport({ migrated: 1 });
      },
    });

    const retry = await runRegisteredDataMigrations(asDb);
    expect(attempts).toBe(1);
    expect(retry.ran).toEqual(['broken']);
    expect(retry.skipped).toEqual(['before', 'after']);
    expect(retry.failed).toEqual([]);
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'broken' })).not.toBeNull();
  });

  it('stringifies a non-Error throw and never rejects', async () => {
    const db = new FakeDb();
    registerDataMigration({
      id: 'weird',
      description: 'weird',
      run: async () => {
        throw 'plain string failure';
      },
    });

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof runRegisteredDataMigrations>>;
    try {
      result = await runRegisteredDataMigrations(db.asDb());
    } finally {
      quiet.mockRestore();
    }

    expect(result!.failed).toEqual([{ id: 'weird', error: 'plain string failure' }]);
    expect(result!.entries).toEqual([
      { id: 'weird', status: 'failed', error: 'plain string failure' },
    ]);
  });
});

describe('snapshots', () => {
  beforeEach(() => clearRegisteredDataMigrations());
  afterEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('stores the ORIGINAL document once with the exact snapshot shape (first capture wins)', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const now = new Date('2026-12-25T11:00:00Z');

    registerDataMigration({
      id: 'snap-mig',
      description: 'snapshotter',
      run: async (ctx) => {
        const doc: Record<string, any> = { _id: 'd1', name: 'original', count: 1 };
        await ctx.snapshot('things', doc);
        // Mutate the source doc and re-snapshot: the FIRST capture must survive.
        doc.name = 'changed';
        doc.count = 2;
        await ctx.snapshot('things', doc);
        return makeReport({ scanned: 1, migrated: 1 });
      },
    });

    await runRegisteredDataMigrations(asDb, { now });

    const snapshots = db.collection(MIGRATION_SNAPSHOTS_COLLECTION);
    expect(await snapshots.countDocuments()).toBe(1);
    const row = await snapshots.findOne({ _id: 'snap-mig:things:d1' });
    expect(row).toEqual({
      _id: 'snap-mig:things:d1',
      migration_id: 'snap-mig',
      collection: 'things',
      doc_id: 'd1',
      doc: { _id: 'd1', name: 'original', count: 1 },
      captured_at: now,
    });
  });

  it('keeps the original even when the caller mutates the object it passed in', async () => {
    const db = new FakeDb();
    const shared: Record<string, any> = { _id: 'd9', nested: { v: 1 } };
    let snapshotPromise: Promise<void> | undefined;

    registerDataMigration({
      id: 'clone-mig',
      description: 'clone check',
      run: async (ctx) => {
        snapshotPromise = ctx.snapshot('things', shared);
        await snapshotPromise;
        shared.nested.v = 99;
        return makeReport();
      },
    });

    await runRegisteredDataMigrations(db.asDb());

    const row = await db
      .collection(MIGRATION_SNAPSHOTS_COLLECTION)
      .findOne({ _id: 'clone-mig:things:d9' });
    expect(row!.doc).toEqual({ _id: 'd9', nested: { v: 1 } });
  });
});

describe('reverse', () => {
  beforeEach(() => clearRegisteredDataMigrations());
  afterEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns failed for an unknown migration id without throwing', async () => {
    const db = new FakeDb();
    const result = await reverseRegisteredDataMigration(db.asDb(), 'does-not-exist');
    expect(result).toEqual({
      id: 'does-not-exist',
      status: 'failed',
      snapshotsRestored: 0,
      error: 'unknown migration: does-not-exist',
    });
    expect(db.collections.size).toBe(0);
  });

  it('returns not-applied when there is no ledger row for the id', async () => {
    const db = new FakeDb();
    registerDataMigration({ id: 'never-ran', description: 'x', run: async () => makeReport() });

    const result = await reverseRegisteredDataMigration(db.asDb(), 'never-ran');
    expect(result).toEqual({ id: 'never-ran', status: 'not-applied', snapshotsRestored: 0 });
  });

  it('runs reverse, restores snapshotted originals, removes the new docs, and cleans ledger + snapshots', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();
    const appliedAt = new Date('2026-12-25T12:00:00Z');
    const reverseNow = new Date('2026-12-25T13:00:00Z');
    await db.collection('docs').insertOne({ _id: 'd1', name: 'orig', version: 1 });

    const reverseCalls: Array<{ db: unknown; now: Date }> = [];
    const reverseReport = makeReport({ scanned: 1, migrated: 0, skipped: 1, details: { rolled: true } });

    registerDataMigration({
      id: 'rename-docs',
      description: 'rename docs',
      run: async (ctx) => {
        const docs = ctx.db.collection('docs');
        const original = await docs.findOne({ _id: 'd1' });
        await ctx.snapshot('docs', original!);
        await docs.updateOne({ _id: 'd1' }, { $set: { name: 'migrated', added: true } });
        await docs.insertOne({ _id: 'd2', name: 'inserted' });
        return makeReport({ scanned: 1, migrated: 1 });
      },
      reverse: async (ctx) => {
        reverseCalls.push(ctx);
        await ctx.db.collection('docs').deleteOne({ _id: 'd2' });
        return reverseReport;
      },
    });

    // Apply, then mutate again after apply to prove restoration puts back ORIGINAL.
    await runRegisteredDataMigrations(asDb, { now: appliedAt });
    await db.collection('docs').updateOne({ _id: 'd1' }, { $set: { name: 'changed-again' } });
    expect(await db.collection('docs').findOne({ _id: 'd1' })).toMatchObject({ name: 'changed-again' });
    expect(await db.collection('docs').findOne({ _id: 'd2' })).not.toBeNull();

    const result = await reverseRegisteredDataMigration(asDb, 'rename-docs', { now: reverseNow });

    expect(reverseCalls).toEqual([{ db: asDb, now: reverseNow }]);
    expect(result).toEqual({
      id: 'rename-docs',
      status: 'reverted',
      report: reverseReport,
      snapshotsRestored: 1,
    });

    const restored = await db.collection('docs').findOne({ _id: 'd1' });
    expect(restored).toEqual({ _id: 'd1', name: 'orig', version: 1 });
    expect(await db.collection('docs').findOne({ _id: 'd2' })).toBeNull();
    expect(await db.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'rename-docs' })).toBeNull();
  });

  it('restores snapshots even when the migration defines no reverse hook', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();

    registerDataMigration({
      id: 'no-reverse-hook',
      description: 'no reverse',
      run: async (ctx) => {
        const docs = ctx.db.collection('things');
        const original = await docs.findOne({ _id: 'x' });
        await ctx.snapshot('things', original!);
        await docs.updateOne({ _id: 'x' }, { $set: { v: 2 } });
        return makeReport({ scanned: 1, migrated: 1 });
      },
    });
    await db.collection('things').insertOne({ _id: 'x', v: 1 });
    await runRegisteredDataMigrations(asDb);

    const result = await reverseRegisteredDataMigration(asDb, 'no-reverse-hook');
    expect(result).toEqual({
      id: 'no-reverse-hook',
      status: 'reverted',
      snapshotsRestored: 1,
    });
    expect(result.report).toBeUndefined();
    expect(await db.collection('things').findOne({ _id: 'x' })).toEqual({ _id: 'x', v: 1 });
  });

  it('leaves ledger and snapshots intact when reverse throws', async () => {
    const db = new FakeDb();
    const asDb = db.asDb();

    registerDataMigration({
      id: 'bad-reverse',
      description: 'bad reverse',
      run: async (ctx) => {
        const docs = ctx.db.collection('things');
        const original = await docs.findOne({ _id: 'x' });
        await ctx.snapshot('things', original!);
        await docs.updateOne({ _id: 'x' }, { $set: { v: 2 } });
        return makeReport({ scanned: 1, migrated: 1 });
      },
      reverse: async () => {
        throw new Error('reverse exploded');
      },
    });
    await db.collection('things').insertOne({ _id: 'x', v: 1 });
    await runRegisteredDataMigrations(asDb);

    const result = await reverseRegisteredDataMigration(asDb, 'bad-reverse');
    expect(result).toEqual({
      id: 'bad-reverse',
      status: 'failed',
      snapshotsRestored: 0,
      error: 'reverse exploded',
    });

    // Untouched: ledger row still exists, snapshot still captured, doc still migrated.
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'bad-reverse' })).not.toBeNull();
    expect(await db.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(1);
    expect(await db.collection('things').findOne({ _id: 'x' })).toEqual({ _id: 'x', v: 2 });
  });
});

describe('kill switch KATRA_DISABLE_DATA_MIGRATIONS', () => {
  beforeEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    clearRegisteredDataMigrations();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  for (const flagValue of ['1', 'true']) {
    it(`does nothing when set to '${flagValue}'`, async () => {
      const db = new FakeDb();
      let calls = 0;
      registerDataMigration({
        id: 'a',
        description: 'a',
        run: async () => {
          calls++;
          return makeReport();
        },
      });
      registerDataMigration({
        id: 'b',
        description: 'b',
        run: async () => {
          calls++;
          return makeReport();
        },
      });
      vi.stubEnv('KATRA_DISABLE_DATA_MIGRATIONS', flagValue);

      const result = await runRegisteredDataMigrations(db.asDb());

      expect(calls).toBe(0);
      expect(result).toEqual({
        ran: [],
        skipped: ['a', 'b'],
        failed: [],
        entries: [
          { id: 'a', status: 'skipped' },
          { id: 'b', status: 'skipped' },
        ],
      });
      // The ledger was never touched — the collections were not even opened.
      expect(db.collections.size).toBe(0);

      // Unsetting the flag lets the same migrations apply.
      vi.unstubAllEnvs();
      const applied = await runRegisteredDataMigrations(db.asDb());
      expect(calls).toBe(2);
      expect(applied.ran).toEqual(['a', 'b']);
    });
  }
});

describe('boot wiring: runDatabaseMigrations invokes registered data migrations', () => {
  beforeEach(() => {
    clearRegisteredDataMigrations();
    clearRegisteredIndexProviders();
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    clearRegisteredDataMigrations();
    clearRegisteredIndexProviders();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('runs a registered data migration after index providers and writes its ledger row', async () => {
    const db = new FakeDb();
    // Pre-create every declared index so validation succeeds immediately and
    // the test does not wait on IndexManager's per-index pauses.
    for (const [collectionName, definitions] of Object.entries(
      kernelIndexManagement.MEMORY_SYSTEM_INDEXES,
    )) {
      for (const definition of definitions) {
        await db.collection(collectionName).createIndex(definition.keys, definition.options);
      }
    }

    const order: string[] = [];
    const report = makeReport({ scanned: 3, migrated: 3 });
    registerDataMigration({
      id: 'boot-migration',
      description: 'runs at boot',
      run: async (ctx) => {
        order.push('data-migration');
        expect(ctx.dryRun).toBe(false);
        return report;
      },
    });

    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }),
    );
    try {
      await kernelMigrations.runDatabaseMigrations(db.asDb());
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(order).toEqual(['data-migration']);
    expect(logs.join('\n')).toMatch(/Data migrations: 1 ran, 0 skipped, 0 failed/);
    const ledgerRow = await db
      .collection(DATA_MIGRATIONS_COLLECTION)
      .findOne({ _id: 'boot-migration' });
    expect(ledgerRow).toMatchObject({
      _id: 'boot-migration',
      report,
    });
    expect(ledgerRow!.applied_at).toBeInstanceOf(Date);
  });

  it('a failed data migration does not stop the boot migration runner', async () => {
    const db = new FakeDb();
    for (const [collectionName, definitions] of Object.entries(
      kernelIndexManagement.MEMORY_SYSTEM_INDEXES,
    )) {
      for (const definition of definitions) {
        await db.collection(collectionName).createIndex(definition.keys, definition.options);
      }
    }

    registerDataMigration({
      id: 'boot-broken',
      description: 'throws at boot',
      run: async () => {
        throw new Error('boot migration boom');
      },
    });
    registerDataMigration({
      id: 'boot-healthy',
      description: 'runs after the broken one',
      run: async () => makeReport({ migrated: 1 }),
    });

    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }),
    );
    try {
      await kernelMigrations.runDatabaseMigrations(db.asDb());
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(logs.join('\n')).toMatch(/Data migrations: 1 ran, 0 skipped, 1 failed/);
    expect(logs.join('\n')).toMatch(/Database migrations completed successfully/);
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'boot-broken' })).toBeNull();
    expect(await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: 'boot-healthy' })).not.toBeNull();
  });
});
