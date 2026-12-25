/**
 * Scope + salience data backfill — salience half (F6.4).
 *
 * Generates trace-ready `salience_inputs` rows (numbers only, per identity)
 * for the newest `MAX_TRACE_READY_INPUTS` episodic events per identity that
 * predate the F4.8 attention-gate persistence. Uses the SAME computation and
 * persistence path as ingestion (`ingestSalienceParams` +
 * `computeStampedSalience` + `persistSalienceInput`), so the backfilled rows
 * are indistinguishable from live ones and stay bounded per identity.
 *
 * Reversible through the ledger's `details.inserted_ids` (the F6.3 pattern):
 * reverse deletes exactly the rows this migration wrote and never touches
 * `episodic_events`.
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
import {
  ingestSalienceParams,
  MAX_TRACE_READY_INPUTS,
  persistSalienceInput,
  SALIENCE_INPUT_COLLECTION,
  SalienceService,
} from './salience-service.js';

export const SALIENCE_DATA_MIGRATION_ID = 'salience-input-backfill';

interface EventCandidate {
  event: Record<string, any>;
  rawTime: unknown;
  ms: number | null;
}

/** Parse an event's timestamp to epoch ms; unparseable/absent reads as null. */
function eventTimeMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const ms = raw instanceof Date ? raw.getTime() : new Date(raw as any).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function runBackfill(ctx: DataMigrationContext): Promise<MigrationReport> {
  const { db, dryRun, now } = ctx;
  const events = await db.collection('episodic_events').find({}).toArray();

  let migrated = 0;
  let skipped = 0;
  let conflicts = 0;
  let persistFailures = 0;
  let truncated = 0;
  let selected = 0;
  const insertedIds: string[] = [];
  const byUser = new Map<string, EventCandidate[]>();

  for (const event of events) {
    const rawUserId = (event as Record<string, any>).user_id;
    const userId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
    if (userId === '') {
      // Personal collection rows need an identity to be stamped and read back.
      conflicts++;
      continue;
    }
    const rawTime =
      (event as Record<string, any>).timestamp ?? (event as Record<string, any>).created_at;
    const candidate: EventCandidate = { event, rawTime, ms: eventTimeMs(rawTime) };
    const existing = byUser.get(userId);
    if (existing) existing.push(candidate);
    else byUser.set(userId, [candidate]);
  }

  const service = SalienceService.get_instance();

  for (const [userId, candidates] of byUser) {
    const ordered = [...candidates].sort((left, right) => {
      if (left.ms === null && right.ms === null) return 0;
      if (left.ms === null) return 1;
      if (right.ms === null) return -1;
      return right.ms - left.ms;
    });
    const ring = ordered.slice(0, MAX_TRACE_READY_INPUTS);
    const beyondRing = ordered.length - ring.length;
    skipped += beyondRing;
    truncated += beyondRing;

    for (const candidate of ring) {
      selected++;
      const params = ingestSalienceParams(
        {
          timestamp: candidate.rawTime as any,
          user_id: userId,
          metadata: (candidate.event as any).metadata,
        },
        now.getTime(),
      );
      const createdAt =
        candidate.ms !== null ? new Date(candidate.ms).toISOString() : now.toISOString();
      const { trace_ready } = service.computeStampedSalience(
        params,
        { user_id: userId },
        createdAt,
      );

      if (dryRun) {
        migrated++;
        continue;
      }

      const saved = await persistSalienceInput(db, trace_ready);
      if (saved.persisted) {
        migrated++;
        insertedIds.push(trace_ready.input_id);
      } else {
        conflicts++;
        persistFailures++;
      }
    }
  }

  return {
    scanned: selected,
    migrated,
    skipped,
    conflicts,
    details: {
      inserted_ids: insertedIds,
      users: byUser.size,
      truncated,
      persist_failures: persistFailures,
    },
  };
}

async function reverseBackfill(ctx: { db: Db; now: Date }): Promise<MigrationReport> {
  const row = await ctx.db
    .collection('data_migrations')
    .findOne({ _id: SALIENCE_DATA_MIGRATION_ID } as any);
  const rawIds = (row as any)?.report?.details?.inserted_ids;
  const ids: string[] = Array.isArray(rawIds) ? rawIds.map((id) => String(id)) : [];

  let deleted = 0;
  if (ids.length > 0) {
    const result = await ctx.db
      .collection(SALIENCE_INPUT_COLLECTION)
      .deleteMany({ input_id: { $in: ids } });
    deleted = result.deletedCount ?? 0;
  }

  return {
    scanned: ids.length,
    migrated: deleted,
    skipped: ids.length - deleted,
    conflicts: 0,
  };
}

export const salienceDataBackfillMigration: DataMigration = {
  id: SALIENCE_DATA_MIGRATION_ID,
  description:
    'Backfill trace-ready salience inputs for pre-attention-gate episodic events (newest 100 per identity)',
  run: runBackfill,
  reverse: reverseBackfill,
};

export function registerSalienceDataMigration(): void {
  registerDataMigration(salienceDataBackfillMigration);
}
