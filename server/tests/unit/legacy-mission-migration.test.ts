/**
 * Unit tests: legacy mission backfill migration + dashboard dual-read (F6.3).
 *
 * Covers:
 *  - registration of the backfill by id;
 *  - the backfill: legacy `memory_missions` -> `mission_states` via
 *    `adaptLegacyMission`, report + ledger, legacy untouched, no events;
 *  - idempotency (ledger skip; pre-existing native state skipped, not overwritten);
 *  - conflicts (legacy docs with no usable id) and id resolution from `id`;
 *  - dry-run (same report, no states, no ledger);
 *  - reverse (deletes exactly `inserted_ids`, leaves native + legacy docs,
 *    status 'reverted', ledger removed, second reverse 'not-applied'; empty or
 *    missing `inserted_ids` deletes nothing and does not throw);
 *  - dual-read `listMissions`: unmigrated legacy missions render with the
 *    unified `missionJson` shape, unified rows win on colliding ids, untrusted
 *    visibility is own/shared, plane off is unchanged, and the merged list is
 *    sorted by `updated_at` desc.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB.asDb(),
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  LEGACY_MISSION_MIGRATION_ID,
  legacyMissionBackfillMigration,
  registerLegacyMissionDataMigration,
} from '../../src/services/mission-cognition/legacy-mission-migration.js';
import { adaptLegacyMission } from '../../src/services/mission-cognition/adapter.js';
import {
  DATA_MIGRATIONS_COLLECTION,
  MIGRATION_SNAPSHOTS_COLLECTION,
  clearRegisteredDataMigrations,
  listRegisteredDataMigrations,
  runRegisteredDataMigrations,
  reverseRegisteredDataMigration,
} from '../../src/kernel/bootstrap/data-migrations.js';
import {
  listMissions,
  missionJson,
  PLANE_OFF_REASON,
} from '../../src/services/orchestration/cognition-dashboard-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'operator', trusted: true };
const untrusted: CallerIdentity = { user_id: 'client-agent', trusted: false };

const NOW = new Date('2026-12-25T10:00:00.000Z');
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const T3 = '2026-01-03T00:00:00.000Z';
const T4 = '2026-01-04T00:00:00.000Z';
const T5 = '2026-01-05T00:00:00.000Z';

const ACTIVE_LEGACY = {
  _id: 'legacy_active',
  user_id: 'agent-a',
  status: 'ACTIVE',
  meta_goal: 'Ship the legacy bridge',
  task_tree: [
    { id: 't1', description: 'Wire adoption', status: 'PENDING' },
    { id: 't2', description: 'Verify events', status: 'IN_PROGRESS' },
  ],
  shared_id: 'team-x',
  created_at: T1,
  updated_at: T2,
};

const COMPLETED_LEGACY = {
  _id: 'legacy_done',
  user_id: 'agent-b',
  status: 'COMPLETED',
  meta_goal: 'Retire the old path',
  task_tree: [{ id: 't1', description: 'Cut over', status: 'COMPLETED' }],
  created_at: T1,
  updated_at: T2,
};

async function seedLegacyMissions(fakeDb: FakeDb): Promise<void> {
  await fakeDb.collection('memory_missions').insertOne(ACTIVE_LEGACY);
  await fakeDb.collection('memory_missions').insertOne(COMPLETED_LEGACY);
}

beforeEach(() => {
  FAKE_DB.reset();
  clearRegisteredDataMigrations();
  delete process.env.COGNITIVE_CONTROL_ENABLED;
  delete process.env.COGNITIVE_SCHEDULER_MODE;
  delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
});

afterEach(() => {
  clearRegisteredDataMigrations();
  FAKE_DB.reset();
  delete process.env.COGNITIVE_CONTROL_ENABLED;
  delete process.env.COGNITIVE_SCHEDULER_MODE;
  delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
  vi.restoreAllMocks();
});

describe('registration', () => {
  it('registers the backfill once by id (repeated registration is idempotent)', () => {
    registerLegacyMissionDataMigration();
    registerLegacyMissionDataMigration();

    expect(listRegisteredDataMigrations()).toEqual([LEGACY_MISSION_MIGRATION_ID]);
    expect(legacyMissionBackfillMigration.id).toBe(LEGACY_MISSION_MIGRATION_ID);
    expect(typeof legacyMissionBackfillMigration.run).toBe('function');
    expect(typeof legacyMissionBackfillMigration.reverse).toBe('function');
  });
});

describe('backfill migration', () => {
  it('copies 2 legacy missions into mission_states via adaptLegacyMission, records report + ledger, and emits no events', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyMissions(fakeDb);
    registerLegacyMissionDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.ran).toEqual([LEGACY_MISSION_MIGRATION_ID]);
    expect(result.skipped).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.entries).toEqual([
      {
        id: LEGACY_MISSION_MIGRATION_ID,
        status: 'applied',
        report: {
          scanned: 2,
          migrated: 2,
          skipped: 0,
          conflicts: 0,
          details: { inserted_ids: ['legacy_active', 'legacy_done'] },
        },
      },
    ]);

    const states = fakeDb.collection('mission_states').docs;
    expect(states).toHaveLength(2);
    expect(states).toEqual([
      adaptLegacyMission({ ...ACTIVE_LEGACY, _id: 'legacy_active', id: 'legacy_active' } as any),
      adaptLegacyMission({ ...COMPLETED_LEGACY, _id: 'legacy_done', id: 'legacy_done' } as any),
    ]);

    expect(states[0]).toMatchObject({
      mission_id: 'legacy_active',
      title: 'Ship the legacy bridge',
      intent: 'Ship the legacy bridge',
      status: 'active',
      owner_id: 'agent-a',
      shared_id: 'team-x',
      authority_class: 'B',
      version: 1,
    });
    expect(states[0].objectives).toEqual([
      { id: 't1', description: 'Wire adoption', status: 'pending', owner_id: 'agent-a', dependency_ids: [] },
      { id: 't2', description: 'Verify events', status: 'in_progress', owner_id: 'agent-a', dependency_ids: [] },
    ]);
    expect(states[1]).toMatchObject({
      mission_id: 'legacy_done',
      title: 'Retire the old path',
      status: 'completed',
      owner_id: 'agent-b',
    });
    expect(states[1].objectives).toEqual([
      { id: 't1', description: 'Cut over', status: 'completed', owner_id: 'agent-b', dependency_ids: [] },
    ]);
    expect(states[1].shared_id).toBeUndefined();

    // Legacy docs are copied, never moved or deleted.
    expect(fakeDb.collection('memory_missions').docs).toHaveLength(2);
    // The ledger row is the audit record — the backfill emits no mission_events.
    expect(fakeDb.collection('mission_events').docs).toHaveLength(0);

    const ledgerRow = await fakeDb
      .collection(DATA_MIGRATIONS_COLLECTION)
      .findOne({ _id: LEGACY_MISSION_MIGRATION_ID });
    expect(ledgerRow).toMatchObject({
      _id: LEGACY_MISSION_MIGRATION_ID,
      applied_at: NOW,
      report: result.entries[0].report,
    });
  });

  it('resolves the mission id from `id` when `_id` is absent', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_missions').insertOne({
      id: 'legacy_id_shape',
      user_id: 'agent-a',
      status: 'PAUSED',
      meta_goal: 'id-shaped legacy mission',
      task_tree: [{ id: 't1', description: 'Next step', status: 'BLOCKED' }],
      created_at: T1,
      updated_at: T2,
    });
    registerLegacyMissionDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries[0].report).toEqual({
      scanned: 1,
      migrated: 1,
      skipped: 0,
      conflicts: 0,
      details: { inserted_ids: ['legacy_id_shape'] },
    });
    const states = fakeDb.collection('mission_states').docs;
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      mission_id: 'legacy_id_shape',
      title: 'id-shaped legacy mission',
      status: 'paused',
      owner_id: 'agent-a',
    });
    expect(states[0].objectives).toEqual([
      { id: 't1', description: 'Next step', status: 'blocked', owner_id: 'agent-a', dependency_ids: [] },
    ]);
  });

  it('is idempotent: a second run is skipped by the ledger, writes nothing and leaves the report unchanged', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyMissions(fakeDb);
    registerLegacyMissionDataMigration();

    const first = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const second = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(second.ran).toEqual([]);
    expect(second.skipped).toEqual([LEGACY_MISSION_MIGRATION_ID]);
    expect(second.entries).toEqual([{ id: LEGACY_MISSION_MIGRATION_ID, status: 'skipped' }]);
    expect(fakeDb.collection('mission_states').docs).toHaveLength(2);

    const ledgerRow = await fakeDb
      .collection(DATA_MIGRATIONS_COLLECTION)
      .findOne({ _id: LEGACY_MISSION_MIGRATION_ID });
    expect(ledgerRow?.report).toEqual(first.entries[0].report);
  });

  it('skips a pre-existing native mission_states row with a legacy id without overwriting it, and counts it as skipped', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('mission_states').insertOne({
      schema_version: '1.0',
      mission_id: 'legacy_active',
      version: 4,
      title: 'Unified store wins',
      intent: 'Unified store wins',
      status: 'paused',
      owner_id: 'agent-a',
      success_criteria: [],
      authority_class: 'B',
      objectives: [],
      created_at: T1,
      updated_at: T3,
    });
    await seedLegacyMissions(fakeDb);
    registerLegacyMissionDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });

    expect(result.entries[0].report).toEqual({
      scanned: 2,
      migrated: 1,
      skipped: 1,
      conflicts: 0,
      details: { inserted_ids: ['legacy_done'] },
    });

    const native = await fakeDb
      .collection('mission_states')
      .findOne({ mission_id: 'legacy_active' });
    expect(native).toMatchObject({
      mission_id: 'legacy_active',
      title: 'Unified store wins',
      version: 4,
      status: 'paused',
      updated_at: T3,
    });
    expect(native?.objectives).toEqual([]);
    expect(fakeDb.collection('mission_states').docs).toHaveLength(2);

    // Re-running without a ledger row skips both ids by existence, inserts nothing.
    await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).deleteMany({});
    const rerun = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(rerun.entries[0].report).toEqual({
      scanned: 2,
      migrated: 0,
      skipped: 2,
      conflicts: 0,
      details: { inserted_ids: [] },
    });
    expect(fakeDb.collection('mission_states').docs).toHaveLength(2);
  });

  it('counts legacy docs with no usable id as conflicts, never inserts them, and scanned = migrated + skipped + conflicts', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('memory_missions').insertOne({
      user_id: 'agent-a',
      status: 'ACTIVE',
      meta_goal: 'No id anywhere',
    });
    await fakeDb.collection('memory_missions').insertOne({
      _id: '',
      user_id: 'agent-a',
      status: 'ACTIVE',
      meta_goal: 'Empty id',
    });
    await fakeDb.collection('memory_missions').insertOne({
      _id: 'legacy_ok',
      user_id: 'agent-a',
      status: 'PAUSED',
      meta_goal: 'Has id',
      created_at: T1,
      updated_at: T2,
    });
    registerLegacyMissionDataMigration();

    const result = await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    const report = result.entries[0].report!;

    expect(report).toEqual({
      scanned: 3,
      migrated: 1,
      skipped: 0,
      conflicts: 2,
      details: { inserted_ids: ['legacy_ok'] },
    });
    expect(report.scanned).toBe(report.migrated + report.skipped + report.conflicts);

    const states = fakeDb.collection('mission_states').docs;
    expect(states.map((d) => d.mission_id)).toEqual(['legacy_ok']);
    expect(states[0].status).toBe('paused');
    expect(fakeDb.collection('memory_missions').docs).toHaveLength(3);
    expect(fakeDb.collection('mission_events').docs).toHaveLength(0);
  });

  it('dry-run computes the same counts but writes no mission_states rows, no ledger row and no snapshots', async () => {
    const fakeDb = new FakeDb();
    await seedLegacyMissions(fakeDb);
    registerLegacyMissionDataMigration();

    const dry = await runRegisteredDataMigrations(fakeDb.asDb(), { dryRun: true, now: NOW });

    expect(dry.ran).toEqual([LEGACY_MISSION_MIGRATION_ID]);
    expect(dry.entries).toEqual([
      {
        id: LEGACY_MISSION_MIGRATION_ID,
        status: 'dry-run',
        report: {
          scanned: 2,
          migrated: 2,
          skipped: 0,
          conflicts: 0,
          details: { inserted_ids: [] },
        },
      },
    ]);

    expect(fakeDb.collection('mission_states').docs).toHaveLength(0);
    expect(
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: LEGACY_MISSION_MIGRATION_ID }),
    ).toBeNull();
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);
    expect(fakeDb.collection('memory_missions').docs).toHaveLength(2);
    expect(fakeDb.collection('mission_events').docs).toHaveLength(0);
  });
});

describe('reverse', () => {
  it('deletes exactly the inserted_ids from mission_states, leaves native + legacy docs, and clears the ledger', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('mission_states').insertOne({
      mission_id: 'native_mission',
      title: 'Native Mission',
      version: 1,
      owner_id: 'operator',
      updated_at: T3,
    });
    await seedLegacyMissions(fakeDb);
    registerLegacyMissionDataMigration();

    await runRegisteredDataMigrations(fakeDb.asDb(), { now: NOW });
    expect(fakeDb.collection('mission_states').docs).toHaveLength(3);

    const result = await reverseRegisteredDataMigration(fakeDb.asDb(), LEGACY_MISSION_MIGRATION_ID);

    expect(result).toEqual({
      id: LEGACY_MISSION_MIGRATION_ID,
      status: 'reverted',
      snapshotsRestored: 0,
      report: { scanned: 2, migrated: 2, skipped: 0, conflicts: 0 },
    });
    expect(fakeDb.collection('mission_states').docs).toEqual([
      {
        mission_id: 'native_mission',
        title: 'Native Mission',
        version: 1,
        owner_id: 'operator',
        updated_at: T3,
      },
    ]);
    expect(fakeDb.collection('memory_missions').docs).toHaveLength(2);
    expect(
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: LEGACY_MISSION_MIGRATION_ID }),
    ).toBeNull();
    expect(await fakeDb.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);

    const second = await reverseRegisteredDataMigration(fakeDb.asDb(), LEGACY_MISSION_MIGRATION_ID);
    expect(second).toEqual({
      id: LEGACY_MISSION_MIGRATION_ID,
      status: 'not-applied',
      snapshotsRestored: 0,
    });
  });

  it('reverse with an empty or missing inserted_ids detail deletes nothing and does not throw', async () => {
    const reports = [
      { scanned: 0, migrated: 0, skipped: 0, conflicts: 0 },
      { scanned: 0, migrated: 0, skipped: 0, conflicts: 0, details: {} },
      { scanned: 0, migrated: 0, skipped: 0, conflicts: 0, details: { inserted_ids: [] } },
    ];
    for (const report of reports) {
      const fakeDb = new FakeDb();
      await fakeDb.collection('mission_states').insertOne({
        mission_id: 'native_mission',
        title: 'Native Mission',
        version: 1,
        owner_id: 'operator',
      });
      await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).insertOne({
        _id: LEGACY_MISSION_MIGRATION_ID,
        applied_at: NOW,
        report,
      });
      registerLegacyMissionDataMigration();

      const result = await reverseRegisteredDataMigration(fakeDb.asDb(), LEGACY_MISSION_MIGRATION_ID);

      expect(result).toEqual({
        id: LEGACY_MISSION_MIGRATION_ID,
        status: 'reverted',
        snapshotsRestored: 0,
        report: { scanned: 0, migrated: 0, skipped: 0, conflicts: 0 },
      });
      expect(fakeDb.collection('mission_states').docs).toHaveLength(1);
      expect(fakeDb.collection('mission_states').docs[0].mission_id).toBe('native_mission');
      expect(
        await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).findOne({ _id: LEGACY_MISSION_MIGRATION_ID }),
      ).toBeNull();
    }
  });

  it('reverse counts inserted_ids that no longer exist as skipped', async () => {
    const fakeDb = new FakeDb();
    await fakeDb.collection('mission_states').insertOne({
      mission_id: 'present',
      title: 'Present',
      version: 1,
      owner_id: 'operator',
    });
    await fakeDb.collection(DATA_MIGRATIONS_COLLECTION).insertOne({
      _id: LEGACY_MISSION_MIGRATION_ID,
      applied_at: NOW,
      report: {
        scanned: 2,
        migrated: 2,
        skipped: 0,
        conflicts: 0,
        details: { inserted_ids: ['present', 'ghost'] },
      },
    });
    registerLegacyMissionDataMigration();

    const result = await reverseRegisteredDataMigration(fakeDb.asDb(), LEGACY_MISSION_MIGRATION_ID);

    expect(result).toEqual({
      id: LEGACY_MISSION_MIGRATION_ID,
      status: 'reverted',
      snapshotsRestored: 0,
      report: { scanned: 2, migrated: 1, skipped: 1, conflicts: 0 },
    });
    expect(fakeDb.collection('mission_states').docs).toHaveLength(0);
  });
});

describe('listMissions dual-read', () => {
  function seedUnified(
    missionId: string,
    ownerId: string,
    updatedAt: string,
    extra: Record<string, unknown> = {},
  ): void {
    FAKE_DB.collection('mission_states').docs.push({
      schema_version: '1.0',
      mission_id: missionId,
      version: 1,
      title: `Unified ${missionId}`,
      intent: 'unified intent',
      status: 'active',
      authority_class: 'B',
      owner_id: ownerId,
      success_criteria: [],
      stop_conditions: [],
      created_at: T1,
      updated_at: updatedAt,
      ...extra,
    });
  }

  it('renders visible legacy missions not yet in mission_states with the unified missionJson shape and skips legacy docs with no id', async () => {
    FAKE_DB.collection('memory_missions').docs.push(
      ACTIVE_LEGACY,
      {
        id: 'legacy_id_shape',
        user_id: 'agent-b',
        status: 'PAUSED',
        meta_goal: 'id-shaped legacy mission',
        task_tree: [{ id: 't1', description: 'Next step', status: 'BLOCKED' }],
        created_at: T2,
        updated_at: T3,
      },
      {
        user_id: 'agent-a',
        status: 'ACTIVE',
        meta_goal: 'No id anywhere',
      },
    );

    const result = await listMissions(trusted);

    expect(result.status).toBe(200);
    expect(result.body.plane).toBe('write');
    const missions = result.body.missions as any[];
    expect(missions).toHaveLength(2);
    expect(missions.map((m) => m.mission_id).sort()).toEqual(['legacy_active', 'legacy_id_shape']);

    const active = missions.find((m) => m.mission_id === 'legacy_active');
    expect(active).toEqual(
      missionJson(adaptLegacyMission({ ...ACTIVE_LEGACY, _id: 'legacy_active', id: 'legacy_active' } as any)),
    );
    expect(active).toMatchObject({
      mission_id: 'legacy_active',
      title: 'Ship the legacy bridge',
      intent: 'Ship the legacy bridge',
      status: 'active',
      owner_id: 'agent-a',
      shared_id: 'team-x',
      version: 1,
      authority_class: 'B',
      created_at: T1,
      updated_at: T2,
    });

    const paused = missions.find((m) => m.mission_id === 'legacy_id_shape');
    expect(paused).toMatchObject({
      mission_id: 'legacy_id_shape',
      title: 'id-shaped legacy mission',
      status: 'paused',
      owner_id: 'agent-b',
      shared_id: null,
    });
    expect(missions.some((m) => m.title === 'No id anywhere')).toBe(false);
  });

  it('a legacy mission whose id already exists in mission_states appears once and the unified row wins', async () => {
    seedUnified('legacy_active', 'agent-a', T5, {
      title: 'Unified wins',
      status: 'paused',
    });
    FAKE_DB.collection('memory_missions').docs.push({
      _id: 'legacy_active',
      user_id: 'agent-a',
      status: 'ACTIVE',
      meta_goal: 'Legacy loses',
      created_at: T1,
      updated_at: T2,
    });

    const result = await listMissions(trusted);
    const missions = result.body.missions as any[];

    expect(missions).toHaveLength(1);
    expect(missions[0]).toMatchObject({
      mission_id: 'legacy_active',
      title: 'Unified wins',
      status: 'paused',
      updated_at: T5,
    });
    expect(JSON.stringify(missions)).not.toContain('Legacy loses');
  });

  it('untrusted callers see only legacy missions they own or that carry a shared_id', async () => {
    seedUnified('unified_own', 'client-agent', T2);
    seedUnified('unified_shared', 'other-owner', T2, { shared_id: 'team-x' });
    seedUnified('unified_hidden', 'other-owner', T2);
    FAKE_DB.collection('memory_missions').docs.push(
      { _id: 'legacy_own', user_id: 'client-agent', status: 'ACTIVE', meta_goal: 'Own legacy', updated_at: T2 },
      { _id: 'legacy_shared', user_id: 'other-owner', status: 'ACTIVE', meta_goal: 'Shared legacy', shared_id: 'team-x', updated_at: T1 },
      { _id: 'legacy_hidden', user_id: 'other-owner', status: 'ACTIVE', meta_goal: 'Hidden legacy', updated_at: T2 },
    );

    const untrustedList = await listMissions(untrusted);
    const untrustedIds = (untrustedList.body.missions as any[]).map((m) => m.mission_id).sort();
    expect(untrustedIds).toEqual(['legacy_own', 'legacy_shared', 'unified_own', 'unified_shared']);

    const trustedList = await listMissions(trusted);
    const trustedIds = (trustedList.body.missions as any[]).map((m) => m.mission_id).sort();
    expect(trustedIds).toEqual([
      'legacy_hidden',
      'legacy_own',
      'legacy_shared',
      'unified_hidden',
      'unified_own',
      'unified_shared',
    ]);
  });

  it('plane off still returns the explicit off response with an empty missions list', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    seedUnified('u1', 'operator', T2);
    FAKE_DB.collection('memory_missions').docs.push({
      _id: 'legacy1',
      user_id: 'operator',
      status: 'ACTIVE',
      meta_goal: 'Legacy',
      updated_at: T2,
    });

    const result = await listMissions(trusted);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ plane: 'off', reason: PLANE_OFF_REASON, missions: [] });
  });

  it('sorts the merged unified + legacy list by updated_at desc', async () => {
    seedUnified('u_old', 'agent-a', T1);
    seedUnified('u_new', 'agent-a', T4);
    FAKE_DB.collection('memory_missions').docs.push(
      { _id: 'l_mid', user_id: 'agent-a', status: 'ACTIVE', meta_goal: 'Mid', updated_at: T2 },
      { _id: 'l_newest', user_id: 'agent-a', status: 'ACTIVE', meta_goal: 'Newest', updated_at: T5 },
    );

    const result = await listMissions(trusted);
    const missions = result.body.missions as any[];

    expect(missions.map((m) => m.mission_id)).toEqual(['l_newest', 'u_new', 'l_mid', 'u_old']);
    expect(missions.map((m) => m.updated_at)).toEqual([T5, T4, T2, T1]);
  });
});
