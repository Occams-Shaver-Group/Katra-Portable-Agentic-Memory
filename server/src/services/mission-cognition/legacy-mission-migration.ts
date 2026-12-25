/**
 * Legacy-mission backfill migration (F6.3).
 *
 * Copies every legacy `memory_missions` doc into the unified `mission_states`
 * store using the shared `adaptLegacyMission` mapping. Legacy docs are never
 * moved or deleted, and existing unified states (native or already adopted)
 * are never overwritten — a legacy id already present in `mission_states` is
 * counted as skipped.
 *
 * Built on the F6.1 data-migration framework. Pure module: the database handle
 * arrives through the migration context — no connection import.
 */
import type { Db } from 'mongodb';
import type {
  DataMigration,
  DataMigrationContext,
  MigrationReport,
} from '../../kernel/bootstrap/data-migrations.js';
import { registerDataMigration } from '../../kernel/bootstrap/data-migrations.js';
import { adaptLegacyMission } from './adapter.js';
import { COLLECTIONS } from './collections.js';

export const LEGACY_MISSION_MIGRATION_ID = 'legacy-mission-backfill';

function resolveMissionId(doc: Record<string, any>): string {
  const rawId = doc._id ?? doc.id;
  return rawId != null && String(rawId) !== '' ? String(rawId) : '';
}

async function runBackfill(ctx: DataMigrationContext): Promise<MigrationReport> {
  const { db, dryRun } = ctx;
  let scanned = 0;
  let migrated = 0;
  let skipped = 0;
  let conflicts = 0;
  const insertedIds: string[] = [];

  const legacyMissions = await db.collection('memory_missions').find({}).toArray();
  for (const doc of legacyMissions) {
    scanned++;
    const missionId = resolveMissionId(doc);
    if (missionId === '') {
      conflicts++;
      continue;
    }

    const existing = await db
      .collection(COLLECTIONS.missionStates)
      .findOne({ mission_id: missionId }, { projection: { _id: 0 } });
    if (existing) {
      skipped++;
      continue;
    }

    const state = adaptLegacyMission({
      ...doc,
      _id: missionId,
      id: String(doc.id ?? missionId),
    } as any);

    if (!dryRun) {
      await db.collection(COLLECTIONS.missionStates).insertOne(state);
      insertedIds.push(missionId);
    }
    migrated++;
  }

  return {
    scanned,
    migrated,
    skipped,
    conflicts,
    details: { inserted_ids: insertedIds },
  };
}

async function reverseBackfill(ctx: { db: Db; now: Date }): Promise<MigrationReport> {
  const row = await ctx.db
    .collection('data_migrations')
    .findOne({ _id: LEGACY_MISSION_MIGRATION_ID } as any);
  const rawIds = (row as any)?.report?.details?.inserted_ids;
  const ids: string[] = Array.isArray(rawIds) ? rawIds.map((id) => String(id)) : [];

  let deleted = 0;
  if (ids.length > 0) {
    const result = await ctx.db
      .collection(COLLECTIONS.missionStates)
      .deleteMany({ mission_id: { $in: ids } });
    deleted = result.deletedCount ?? 0;
  }

  return {
    scanned: ids.length,
    migrated: deleted,
    skipped: ids.length - deleted,
    conflicts: 0,
  };
}

export const legacyMissionBackfillMigration: DataMigration = {
  id: LEGACY_MISSION_MIGRATION_ID,
  description: 'Backfill legacy memory_missions into the unified mission_states store',
  run: runBackfill,
  reverse: reverseBackfill,
};

export function registerLegacyMissionDataMigration(): void {
  registerDataMigration(legacyMissionBackfillMigration);
}
