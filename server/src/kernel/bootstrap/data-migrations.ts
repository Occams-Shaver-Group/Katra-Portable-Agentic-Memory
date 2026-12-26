/**
 * Data-migration framework (F6.1).
 *
 * A registry + runner for *data* migrations (as opposed to schema/index
 * migrations, which live in `migrations.ts`). Every migration is applied at
 * most once via a ledger in `data_migrations`; a dry-run mode writes nothing;
 * and any document a migration mutates is snapshotted first in
 * `migration_snapshots` so the migration can be reversed.
 *
 * Kernel-owned and dependency-free: imports only the mongodb `Db` type.
 */
import { BSON, type Db } from 'mongodb';

export const DATA_MIGRATIONS_COLLECTION = 'data_migrations';
export const MIGRATION_SNAPSHOTS_COLLECTION = 'migration_snapshots';

export interface MigrationReport {
  scanned: number;
  migrated: number;
  skipped: number;
  conflicts: number;
  details?: Record<string, unknown>;
}

export interface DataMigrationContext {
  db: Db;
  dryRun: boolean;
  now: Date;
  /** Capture the ORIGINAL document before mutating it. No-op when dryRun. First capture wins. */
  snapshot(collection: string, doc: Record<string, any>): Promise<void>;
}

export interface DataMigration {
  id: string;
  description: string;
  run(ctx: DataMigrationContext): Promise<MigrationReport>;
  reverse?(ctx: { db: Db; now: Date }): Promise<MigrationReport>;
}

export interface DataMigrationRunEntry {
  id: string;
  status: 'applied' | 'dry-run' | 'skipped' | 'failed';
  report?: MigrationReport;
  error?: string;
}

export interface DataMigrationRunResult {
  ran: string[];
  skipped: string[];
  failed: Array<{ id: string; error: string }>;
  entries: DataMigrationRunEntry[];
}

/**
 * Insertion-ordered registry. Re-registering an existing id REPLACES the
 * definition in place (Map.set keeps the original insertion position), so a
 * reload or test override is idempotent by id and the run order stays
 * deterministic.
 */
const migrations = new Map<string, DataMigration>();

export function registerDataMigration(migration: DataMigration): void {
  migrations.set(migration.id, migration);
}

export function listRegisteredDataMigrations(): string[] {
  return [...migrations.keys()];
}

/** Test helper: empty the registry. */
export function clearRegisteredDataMigrations(): void {
  migrations.clear();
}

function dataMigrationsDisabled(): boolean {
  const value = process.env.KATRA_DISABLE_DATA_MIGRATIONS;
  return value === '1' || value === 'true';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeSnapshot(
  db: Db,
  migrationId: string,
  dryRun: boolean,
  now: Date,
): DataMigrationContext['snapshot'] {
  return async (collection: string, doc: Record<string, any>): Promise<void> => {
    if (dryRun) return;
    const rawId = doc._id as any;
    const idText =
      rawId && typeof rawId === 'object' && typeof rawId.toHexString === 'function'
        ? rawId.toHexString()
        : String(rawId);
    const snapshotId = `${migrationId}:${collection}:${idText}`;
    const snapshots = db.collection(MIGRATION_SNAPSHOTS_COLLECTION);
    const existing = await snapshots.findOne({ _id: snapshotId } as any);
    if (existing) return;
    await snapshots.insertOne({
      _id: snapshotId,
      migration_id: migrationId,
      collection,
      doc_id: doc._id,
      // EJSON round-trip keeps BSON types (ObjectId, Date, Decimal128, …) intact.
      // structuredClone detaches ObjectId from its prototype, which would store
      // the snapshot doc with a plain-object _id, corrupt the document when the
      // snapshot is restored, and collapse every ObjectId snapshot id to
      // '[object Object]' on a re-apply after a reverse.
      doc: BSON.EJSON.parse(BSON.EJSON.stringify(doc)),
      captured_at: now,
    } as any);
  };
}

export async function runRegisteredDataMigrations(
  db: Db,
  opts?: { dryRun?: boolean; now?: Date; only?: string[] },
): Promise<DataMigrationRunResult> {
  const dryRun = opts?.dryRun ?? false;
  const now = opts?.now ?? new Date();
  const only = opts?.only ? new Set(opts.only) : null;

  const ran: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const entries: DataMigrationRunEntry[] = [];

  if (dataMigrationsDisabled()) {
    const ids = listRegisteredDataMigrations();
    for (const id of ids) {
      skipped.push(id);
      entries.push({ id, status: 'skipped' });
    }
    return { ran, skipped, failed, entries };
  }

  for (const [id, migration] of migrations) {
    if (only && !only.has(id)) continue;

    try {
      const ledgerRow = await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: id } as any);
      if (ledgerRow) {
        skipped.push(id);
        entries.push({ id, status: 'skipped' });
        continue;
      }

      const ctx: DataMigrationContext = {
        db,
        dryRun,
        now,
        snapshot: makeSnapshot(db, id, dryRun, now),
      };
      const report = await migration.run(ctx);

      if (dryRun) {
        ran.push(id);
        entries.push({ id, status: 'dry-run', report });
      } else {
        await db
          .collection(DATA_MIGRATIONS_COLLECTION)
          .updateOne({ _id: id } as any, { $set: { applied_at: now, report } }, { upsert: true });
        ran.push(id);
        entries.push({ id, status: 'applied', report });
      }
    } catch (error) {
      const message = errorMessage(error);
      failed.push({ id, error: message });
      entries.push({ id, status: 'failed', error: message });
      try {
        console.error(`⚠️ Data migration "${id}" failed: ${message}`);
      } catch {
        /* logging must never break the bootstrap */
      }
    }
  }

  return { ran, skipped, failed, entries };
}

export interface DataMigrationReverseResult {
  id: string;
  status: 'reverted' | 'not-applied' | 'failed';
  report?: MigrationReport;
  snapshotsRestored: number;
  error?: string;
}

export async function reverseRegisteredDataMigration(
  db: Db,
  id: string,
  opts?: { now?: Date },
): Promise<DataMigrationReverseResult> {
  const migration = migrations.get(id);
  if (!migration) {
    return { id, status: 'failed', snapshotsRestored: 0, error: `unknown migration: ${id}` };
  }

  const now = opts?.now ?? new Date();
  let restored = 0;

  try {
    const ledgerRow = await db.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: id } as any);
    if (!ledgerRow) {
      return { id, status: 'not-applied', snapshotsRestored: 0 };
    }

    let report: MigrationReport | undefined;
    if (migration.reverse) {
      report = await migration.reverse({ db, now });
    }

    const snapshotCollection = db.collection(MIGRATION_SNAPSHOTS_COLLECTION);
    const snapshots = await snapshotCollection.find({ migration_id: id }).toArray();
    for (const snapshot of snapshots) {
      const target = db.collection(snapshot.collection as string);
      await target.deleteOne({ _id: snapshot.doc_id });
      await target.insertOne(snapshot.doc as Record<string, any>);
      restored++;
    }

    await snapshotCollection.deleteMany({ migration_id: id });
    await db.collection(DATA_MIGRATIONS_COLLECTION).deleteOne({ _id: id } as any);

    const result: DataMigrationReverseResult = {
      id,
      status: 'reverted',
      snapshotsRestored: restored,
    };
    if (report !== undefined) result.report = report;
    return result;
  } catch (error) {
    return { id, status: 'failed', snapshotsRestored: restored, error: errorMessage(error) };
  }
}
