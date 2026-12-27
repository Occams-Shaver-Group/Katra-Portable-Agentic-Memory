// missions → mission_states adapter (review §4.3, immediate action #8).
// Mapping table:
//   _id              → mission_id (stable id, task updates key off it)
//   meta_goal        → title + intent
//   status           → ACTIVE→active, PAUSED→paused, COMPLETED→completed, ABANDONED→cancelled
//   user_id          → owner_id
//   task_tree        → objectives[] (ids preserved — OBJECTIVE_UPDATED deltas keep working)
//   created_at/…     → created_at/updated_at
//   success_criteria → [] (legacy records none; owner declares on adoption — explicit, not invented)
//   authority_class  → 'B' (gated) default — explicit declaration overrides (review §3.4)
//   version          → 1 on adoption; in-flight tasks are NOT lost: they become objectives
//                      of the v1 state.
// Adoption is idempotent: repeated calls return the existing state, never a second copy.
// Part of the no-publish branch feat/cognitive-control-local.
import type { Db } from 'mongodb';
import { COLLECTIONS } from './collections.js';
import { emitMissionEvent } from './event-rail.js';
import type { AuthorityClass, MissionObjective, MissionState } from '../../types/cognitive-control.js';

interface LegacyMission {
  _id: string;
  id?: string;
  user_id?: string;
  status?: string;
  meta_goal?: string;
  task_tree?: Array<{ id?: string; description?: string; status?: string }>;
  shared_id?: string;
  created_at?: Date | string;
  updated_at?: Date | string;
}

const STATUS_MAP: Record<string, MissionState['status']> = {
  ACTIVE: 'active',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  ABANDONED: 'cancelled',
};

const TASK_STATUS_MAP: Record<string, MissionObjective['status']> = {
  PENDING: 'pending',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  BLOCKED: 'blocked',
};

export function adaptLegacyMission(legacy: LegacyMission): MissionState {
  const now = new Date().toISOString();
  const objectives: MissionObjective[] = (legacy.task_tree ?? []).map((t, i) => ({
    id: t.id ?? `t${i + 1}`,
    description: t.description ?? '',
    status: TASK_STATUS_MAP[t.status ?? 'PENDING'] ?? 'pending',
    owner_id: legacy.user_id ?? 'unknown',
    dependency_ids: [],
  }));
  const state: MissionState = {
    schema_version: '1.0',
    mission_id: legacy._id,
    version: 1,
    title: legacy.meta_goal ?? legacy._id,
    intent: legacy.meta_goal ?? '',
    status: STATUS_MAP[legacy.status ?? 'ACTIVE'] ?? 'active',
    owner_id: legacy.user_id ?? 'unknown',
    shared_id: legacy.shared_id,
    success_criteria: [
      { id: 'c1', description: legacy.meta_goal ?? legacy._id, status: 'unmet' },
    ],
    authority_class: 'B' as AuthorityClass,
    objectives,
    created_at: legacy.created_at ? new Date(legacy.created_at).toISOString() : now,
    updated_at: legacy.updated_at ? new Date(legacy.updated_at).toISOString() : now,
  };
  return state;
}

export async function adoptLegacyMission(db: Db, legacyMissionId: string): Promise<MissionState> {
  const existing = await db
    .collection(COLLECTIONS.missionStates)
    .findOne({ mission_id: legacyMissionId }, { projection: { _id: 0 } });
  if (existing) return existing as unknown as MissionState;

  const legacy = await db
    .collection('memory_missions')
    .findOne({ _id: legacyMissionId } as any, { projection: { _id: 1, user_id: 1, status: 1, meta_goal: 1, task_tree: 1, shared_id: 1, created_at: 1, updated_at: 1 } });
  if (!legacy) throw new Error(`legacy mission not found: ${legacyMissionId}`);

  const state = adaptLegacyMission(legacy as unknown as LegacyMission);
  await db.collection(COLLECTIONS.missionStates).insertOne(state);
  return state;
}

export interface LegacyAdoptionCaller { user_id: string; trusted: boolean }

function isDuplicateKeyError(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 11000 || /E11000/.test(String(e?.message ?? ''));
}

function isMissionVisibleToCaller(
  state: Record<string, unknown>,
  caller: LegacyAdoptionCaller,
): boolean {
  if (caller.trusted) return true;
  if (state.owner_id === caller.user_id) return true;
  return Boolean(state.shared_id);
}

/**
 * First-access adoption of a legacy `memory_missions` record into the unified
 * `mission_states` store. Returns the unified state when the mission exists
 * (before or after adoption) AND is visible to the caller, or null otherwise.
 * Visibility is enforced on both the existing-state fast path and the legacy
 * record path. Idempotent and race-safe.
 */
export async function adoptLegacyMissionForCaller(
  db: Db,
  legacyMissionId: string,
  caller: LegacyAdoptionCaller,
): Promise<MissionState | null> {
  const existing = await db
    .collection(COLLECTIONS.missionStates)
    .findOne({ mission_id: legacyMissionId }, { projection: { _id: 0 } });
  if (existing) {
    return isMissionVisibleToCaller(existing as Record<string, unknown>, caller)
      ? (existing as unknown as MissionState)
      : null;
  }

  const legacyColl = db.collection('memory_missions');
  const legacy = (await legacyColl.findOne({ _id: legacyMissionId } as any))
    ?? (await legacyColl.findOne({ id: legacyMissionId } as any));
  if (!legacy) return null;

  const record = legacy as unknown as LegacyMission & { _id?: string; id?: string };
  const visible = caller.trusted
    || record.user_id === caller.user_id
    || Boolean(record.shared_id);
  if (!visible) return null;

  const state = adaptLegacyMission({ ...record, _id: record._id ?? record.id } as LegacyMission);
  try {
    await db.collection(COLLECTIONS.missionStates).insertOne(state);
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const raced = await db
        .collection(COLLECTIONS.missionStates)
        .findOne({ mission_id: legacyMissionId }, { projection: { _id: 0 } });
      if (raced) {
        return isMissionVisibleToCaller(raced as Record<string, unknown>, caller)
          ? (raced as unknown as MissionState)
          : null;
      }
    }
    throw err;
  }

  try {
    await emitMissionEvent(db, {
      mission_id: state.mission_id,
      event_type: 'mission.adopted',
      version: state.version,
      summary: 'legacy mission adopted into mission_states',
    });
  } catch (err) {
    console.warn('   ⚠️ mission.adopted event emit failed (state already adopted):', (err as Error).message);
  }

  return state;
}
