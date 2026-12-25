/**
 * Scope + salience data backfill — scope half (F6.4).
 *
 * Two jobs, both on the F6.1 data-migration framework:
 *
 *   A. normalise the `system_settings` `memory_scope` document (valid mode,
 *      non-empty shared_id only where it means something, unique non-empty
 *      hybrid_visible_user_ids). Absent settings are skipped — the boot
 *      seeder (`migrateMemoryScopeDefaults`) owns creation and this
 *      migration never inserts a settings doc.
 *   B. attribute unscoped legacy memory documents (documents with no usable
 *      `user_id`) to the kernel default identity `DEFAULT_USER_ID`. Nothing
 *      else is written: no `shared_id`, no other field.
 *
 * Every mutation is captured with `ctx.snapshot` before the update, so the
 * framework's reverse (`reverseRegisteredDataMigration`) restores the
 * original documents from `migration_snapshots`. This migration defines no
 * reverse hook of its own.
 *
 * Pure module: the database handle arrives through the migration context —
 * no connection import.
 */
import type { Db } from 'mongodb';
import type {
  DataMigration,
  DataMigrationContext,
  MigrationReport,
} from '../../kernel/bootstrap/data-migrations.js';
import { registerDataMigration } from '../../kernel/bootstrap/data-migrations.js';
import { DEFAULT_SHARED_ID, DEFAULT_USER_ID } from '../../kernel/config/defaults.js';

export const SCOPE_DATA_MIGRATION_ID = 'scope-data-backfill';

/** Scope-carrying collections whose legacy docs are attributed to DEFAULT_USER_ID. */
export const SCOPE_BACKFILL_COLLECTIONS: readonly string[] = [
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
];

interface SideStats {
  scanned: number;
  migrated: number;
  skipped: number;
  conflicts: number;
}

function emptyStats(): SideStats {
  return { scanned: 0, migrated: 0, skipped: 0, conflicts: 0 };
}

function normaliseMode(raw: unknown): 'personal' | 'shared' | 'hybrid' {
  return raw === 'personal' || raw === 'shared' || raw === 'hybrid' ? raw : 'personal';
}

function normaliseSharedId(raw: unknown, mode: 'personal' | 'shared' | 'hybrid'): string | null {
  if (typeof raw === 'string' && raw.trim() !== '') return raw;
  return mode === 'shared' ? DEFAULT_SHARED_ID : null;
}

function normaliseVisibleUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value === 'string' && value.trim() !== '') seen.add(value);
  }
  return [...seen];
}

function sameStringArray(raw: unknown, normalised: string[]): boolean {
  if (!Array.isArray(raw) || raw.length !== normalised.length) return false;
  return raw.every((value, index) => value === normalised[index]);
}

async function normaliseSettings(
  ctx: DataMigrationContext,
): Promise<{ stats: SideStats; details: { present: boolean; changed: boolean } }> {
  const { db, dryRun } = ctx;
  const stats = emptyStats();
  const details = { present: false, changed: false };

  const settings = (await db
    .collection('system_settings')
    .findOne({ key: 'memory_scope' })) as Record<string, any> | null;
  if (!settings) return { stats, details };

  details.present = true;
  stats.scanned++;

  const mode = normaliseMode(settings.mode);
  const shared_id = normaliseSharedId(settings.shared_id, mode);
  const hybrid_visible_user_ids = normaliseVisibleUserIds(settings.hybrid_visible_user_ids);
  const changed =
    settings.mode !== mode ||
    settings.shared_id !== shared_id ||
    !sameStringArray(settings.hybrid_visible_user_ids, hybrid_visible_user_ids);
  details.changed = changed;

  if (settings._id === undefined) {
    stats.conflicts++;
  } else if (changed) {
    if (!dryRun) {
      await ctx.snapshot('system_settings', settings);
      await db
        .collection('system_settings')
        .updateOne(
          { _id: settings._id },
          { $set: { mode, shared_id, hybrid_visible_user_ids } },
        );
    }
    stats.migrated++;
  } else {
    stats.skipped++;
  }

  return { stats, details };
}

async function backfillCollections(ctx: DataMigrationContext): Promise<Record<string, SideStats>> {
  const { db, dryRun } = ctx;
  const byCollection: Record<string, SideStats> = {};

  for (const name of SCOPE_BACKFILL_COLLECTIONS) {
    const stats = emptyStats();
    const docs = await db.collection(name).find({}).toArray();
    for (const doc of docs) {
      stats.scanned++;
      if (typeof doc.user_id === 'string' && doc.user_id.trim() !== '') {
        stats.skipped++;
        continue;
      }
      if (doc._id === undefined) {
        stats.conflicts++;
        continue;
      }
      if (!dryRun) {
        await ctx.snapshot(name, doc);
        await db.collection(name).updateOne({ _id: doc._id }, { $set: { user_id: DEFAULT_USER_ID } });
      }
      stats.migrated++;
    }
    byCollection[name] = stats;
  }

  return byCollection;
}

async function runBackfill(ctx: DataMigrationContext): Promise<MigrationReport> {
  const settings = await normaliseSettings(ctx);
  const collections = await backfillCollections(ctx);

  let scanned = settings.stats.scanned;
  let migrated = settings.stats.migrated;
  let skipped = settings.stats.skipped;
  let conflicts = settings.stats.conflicts;
  for (const stats of Object.values(collections)) {
    scanned += stats.scanned;
    migrated += stats.migrated;
    skipped += stats.skipped;
    conflicts += stats.conflicts;
  }

  return {
    scanned,
    migrated,
    skipped,
    conflicts,
    details: {
      settings: settings.details,
      collections,
    },
  };
}

export const scopeDataBackfillMigration: DataMigration = {
  id: SCOPE_DATA_MIGRATION_ID,
  description:
    'Normalise the memory_scope setting and attribute unscoped legacy memory documents to DEFAULT_USER_ID',
  run: runBackfill,
};

export function registerScopeDataMigration(): void {
  registerDataMigration(scopeDataBackfillMigration);
}
