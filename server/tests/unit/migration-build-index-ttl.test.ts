/**
 * Unit tests: migration / index-TTL builds + end-to-end reversible migration
 * cycle (F6.5).
 *
 * Covers:
 *  - A: `runDatabaseMigrations` -> `initializeMemorySystemIndexes` builds every
 *    declared `MEMORY_SYSTEM_INDEXES` index with its declared name, unique/key
 *    and TTL, validates clean, and is idempotent on a second boot;
 *  - B: the mission-cognition index provider builds every declared index/TTL
 *    (including the two `_expires_at` TTL indexes) when
 *    `COGNITIVE_CONTROL_ENABLED=write`, and registers/invokes nothing when the
 *    plane is `off`;
 *  - C: a mixed Phase 6 fixture through the full boot runner applies all four
 *    registered data migrations once (ledger + reconciliation reports), is
 *    idempotent on a second boot, reverses cleanly back to the pre-migration
 *    state (legacy sources untouched, snapshots restored), and re-applies after
 *    rollback.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { FakeDb, type FakeIndex } from '../helpers/fake-mongo.js';
import {
  MEMORY_SYSTEM_INDEXES,
  IndexManager,
} from '../../src/kernel/bootstrap/index-management.js';
import { runDatabaseMigrations } from '../../src/kernel/bootstrap/migrations.js';
import {
  clearRegisteredIndexProviders,
  listRegisteredIndexProviders,
} from '../../src/kernel/bootstrap/index-bootstrap.js';
import {
  DATA_MIGRATIONS_COLLECTION,
  MIGRATION_SNAPSHOTS_COLLECTION,
  clearRegisteredDataMigrations,
  listRegisteredDataMigrations,
  reverseRegisteredDataMigration,
} from '../../src/kernel/bootstrap/data-migrations.js';
import {
  MISSION_COGNITION_INDEX_PROVIDER,
  isMissionCognitionIndexProviderRegistered,
  registerMissionCognitionIndexProvider,
} from '../../src/services/mission-cognition/index-registration.js';
import { COLLECTIONS } from '../../src/services/mission-cognition/collections.js';
import {
  KNOWLEDGE_GRAPH_MIGRATION_ID,
  registerKnowledgeGraphDataMigration,
} from '../../src/services/memory/knowledge-graph-migration.js';
import {
  LEGACY_MISSION_MIGRATION_ID,
  registerLegacyMissionDataMigration,
} from '../../src/services/mission-cognition/legacy-mission-migration.js';
import {
  SCOPE_DATA_MIGRATION_ID,
  registerScopeDataMigration,
} from '../../src/services/memory/scope-data-migration.js';
import {
  SALIENCE_DATA_MIGRATION_ID,
  registerSalienceDataMigration,
} from '../../src/services/processing/salience-data-migration.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const ENV_KEYS = [
  'COGNITIVE_CONTROL_ENABLED',
  'COGNITIVE_SCHEDULER_MODE',
  'COGNITIVE_ACTIVATION_KILL_SWITCH',
  'KATRA_DISABLE_DATA_MIGRATIONS',
  'KATRA_DISABLE_SCHEDULERS',
  'KATRA_USER_ID',
] as const;

let savedEnv: Map<string, string | undefined>;

beforeEach(() => {
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  delete process.env.KATRA_DISABLE_DATA_MIGRATIONS;
  delete process.env.KATRA_DISABLE_SCHEDULERS;
  clearRegisteredIndexProviders();
  clearRegisteredDataMigrations();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearRegisteredIndexProviders();
  clearRegisteredDataMigrations();
  vi.restoreAllMocks();
});

/** Run a boot step with console output silenced, restoring spies at the end. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const spies = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  try {
    return await fn();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

function indexNamed(indexes: FakeIndex[], name: string): FakeIndex | undefined {
  return indexes.find((index) => index.name === name);
}

describe('A — memory system indexes build from declarations', () => {
  it(
    'builds every declared MEMORY_SYSTEM_INDEXES index (name, unique/key, TTL), validates clean, and is idempotent',
    async () => {
      process.env.COGNITIVE_CONTROL_ENABLED = 'off';
      const db = new FakeDb();

      await quietly(() => runDatabaseMigrations(db.asDb()));

      for (const [collectionName, definitions] of Object.entries(MEMORY_SYSTEM_INDEXES)) {
        const listed = await db.collection(collectionName).indexes();
        for (const definition of definitions) {
          const found = listed.find((index) => index.name === definition.options.name);
          expect(found).toBeDefined();
          if (definition.options.unique === true) {
            expect(found!.unique).toBe(true);
            expect(found!.key).toEqual(definition.keys);
          }
          if (definition.options.expireAfterSeconds !== undefined) {
            expect(found!.expireAfterSeconds).toBe(definition.options.expireAfterSeconds);
          }
        }
      }

      expect((await new IndexManager(db.asDb()).validateIndexes()).valid).toBe(true);

      await quietly(() => runDatabaseMigrations(db.asDb()));

      expect((await new IndexManager(db.asDb()).validateIndexes()).valid).toBe(true);

      for (const [collectionName, definitions] of Object.entries(MEMORY_SYSTEM_INDEXES)) {
        const listed = await db.collection(collectionName).indexes();
        for (const definition of definitions) {
          expect(
            listed.filter((index) => index.name === definition.options.name),
          ).toHaveLength(1);
        }
      }
      expect(await db.collection(DATA_MIGRATIONS_COLLECTION).countDocuments()).toBe(0);
    },
    60000,
  );
});

describe('B — mission-cognition indexes / TTLs through the boot provider', () => {
  it(
    'registers and builds every mission-cognition index and TTL when COGNITIVE_CONTROL_ENABLED=write',
    async () => {
      process.env.COGNITIVE_CONTROL_ENABLED = 'write';
      clearRegisteredIndexProviders();
      expect(registerMissionCognitionIndexProvider()).toBe(true);
      expect(isMissionCognitionIndexProviderRegistered()).toBe(true);
      expect(listRegisteredIndexProviders()).toContain(MISSION_COGNITION_INDEX_PROVIDER);

      const db = new FakeDb();
      await quietly(() => runDatabaseMigrations(db.asDb()));

      const expectUnique = async (
        collectionName: string,
        indexName: string,
        key: Record<string, number>,
      ) => {
        const found = indexNamed(await db.collection(collectionName).indexes(), indexName);
        expect(found).toBeDefined();
        expect(found!.unique).toBe(true);
        expect(found!.key).toEqual(key);
      };

      await expectUnique(COLLECTIONS.missionStates, 'ms_mission_unique', { mission_id: 1 });
      await expectUnique(COLLECTIONS.missionStateVersions, 'msv_mission_version_unique', {
        mission_id: 1,
        version: 1,
      });
      await expectUnique(COLLECTIONS.stateDeltas, 'sd_delta_unique', { delta_id: 1 });
      await expectUnique(COLLECTIONS.stateDeltas, 'sd_idem_unique', { idempotency_key: 1 });
      await expectUnique(COLLECTIONS.epistemicEntries, 'le_entry_unique', { entry_id: 1 });
      await expectUnique(COLLECTIONS.cognitiveBatons, 'cb_baton_unique', { baton_id: 1 });
      await expectUnique(COLLECTIONS.activationLedger, 'al_unique', { ledger_id: 1 });
      await expectUnique(COLLECTIONS.skillEvolution, 'se_unique', { entry_id: 1 });
      await expectUnique(COLLECTIONS.skillRegistry, 'sr_skill_unique', { skill: 1 });

      const cbIndexes = await db.collection(COLLECTIONS.cognitiveBatons).indexes();
      const cbTtl = indexNamed(cbIndexes, 'cb_ttl');
      expect(cbTtl).toBeDefined();
      expect(cbTtl!.key).toEqual({ _expires_at: 1 });
      expect(cbTtl!.expireAfterSeconds).toBe(0);

      const meIndexes = await db.collection(COLLECTIONS.missionEvents).indexes();
      const meTtl = indexNamed(meIndexes, 'me_ttl');
      expect(meTtl).toBeDefined();
      expect(meTtl!.key).toEqual({ _expires_at: 1 });
      expect(meTtl!.expireAfterSeconds).toBe(0);

      const schedObserved = indexNamed(
        await db.collection(COLLECTIONS.schedulerDecisions).indexes(),
        'sched_observed',
      );
      expect(schedObserved).toBeDefined();
      expect(schedObserved!.key).toEqual({ 'allocator_observation.observed_at': -1 });

      const ttlIndexes: string[] = [];
      for (const name of Object.values(COLLECTIONS)) {
        const created = db.collection(name).createdIndexes;
        expect(created.length).toBeGreaterThan(0);
        const listed = await db.collection(name).indexes();
        for (const index of listed) {
          if (index.expireAfterSeconds !== undefined) {
            ttlIndexes.push(`${name}.${index.name}`);
          }
        }
      }
      expect(ttlIndexes.sort()).toEqual([
        `${COLLECTIONS.cognitiveBatons}.cb_ttl`,
        `${COLLECTIONS.missionEvents}.me_ttl`,
      ]);
    },
    60000,
  );

  it(
    'registers and invokes nothing when the cognitive plane is off',
    async () => {
      process.env.COGNITIVE_CONTROL_ENABLED = 'off';
      clearRegisteredIndexProviders();
      expect(registerMissionCognitionIndexProvider()).toBe(false);
      expect(isMissionCognitionIndexProviderRegistered()).toBe(false);
      expect(listRegisteredIndexProviders()).toEqual([]);

      const db = new FakeDb();
      await quietly(() => runDatabaseMigrations(db.asDb()));

      for (const name of Object.values(COLLECTIONS)) {
        expect(db.collection(name).createdIndexes).toEqual([]);
      }
    },
    60000,
  );
});

const ORIGINAL_MEMORY_NODE = {
  _id: 'n-legacy',
  user_id: 'alice',
  label: 'Alpha',
  type: 'concept',
  attributes: { note: 'a' },
  created_at: new Date('2026-01-01'),
  updated_at: new Date('2026-01-01'),
};

const ORIGINAL_MEMORY_EDGE = {
  _id: 'e-legacy',
  user_id: 'alice',
  source: 'n-legacy',
  target: 'n-other',
  relationship: 'relates',
  weight: 0.8,
  confidence: 0.7,
  source_episodic_ids: [],
  updated_at: new Date('2026-01-01'),
};

const ORIGINAL_MEMORY_MISSION = {
  _id: 'm-legacy',
  user_id: 'alice',
  status: 'ACTIVE',
  meta_goal: 'Legacy goal',
  task_tree: [{ id: 't1', description: 'do it', status: 'PENDING' }],
  created_at: new Date('2026-01-02'),
  updated_at: new Date('2026-01-02'),
};

const ORIGINAL_EV_1 = {
  _id: 'ev-1',
  user_id: 'alice',
  timestamp: new Date('2026-01-03T00:00:00Z'),
  content: { message: 'hello world' },
  metadata: { emotional_tags: { arousal: 0.7, valence: 0.2 } },
};

const ORIGINAL_EV_ANON = {
  _id: 'ev-anon',
  timestamp: new Date('2026-01-03T01:00:00Z'),
  content: { message: 'anon' },
};

const ORIGINAL_SF_ANON = {
  _id: 'sf-anon',
  content: 'legacy fact without owner',
};

const ORIGINAL_SETTINGS = {
  _id: 'set-scope',
  key: 'memory_scope',
  mode: 'bogus',
  shared_id: '',
  hybrid_visible_user_ids: ['a', 'a'],
};

async function seedPhase6Fixture(db: FakeDb): Promise<void> {
  await db.collection('memory_nodes').insertOne(ORIGINAL_MEMORY_NODE);
  await db.collection('memory_edges').insertOne(ORIGINAL_MEMORY_EDGE);
  await db.collection('memory_missions').insertOne(ORIGINAL_MEMORY_MISSION);
  await db.collection('episodic_events').insertOne(ORIGINAL_EV_1);
  await db.collection('episodic_events').insertOne(ORIGINAL_EV_ANON);
  await db.collection('semantic_facts').insertOne(ORIGINAL_SF_ANON);
  await db.collection('system_settings').insertOne(ORIGINAL_SETTINGS);
}

describe('C — end-to-end reversible migration cycle through runDatabaseMigrations', () => {
  it(
    'applies all four migrations once with reconciliation reports, is idempotent, reverses cleanly, and re-applies after rollback',
    async () => {
      process.env.COGNITIVE_CONTROL_ENABLED = 'off';
      const db = new FakeDb();
      await seedPhase6Fixture(db);

      // Registration order is the real boot order (composition/bootstrap.ts):
      // scope runs before salience so ev-anon is attributed before salience
      // reads episodic_events, keeping the salience report invariant intact.
      registerKnowledgeGraphDataMigration();
      registerLegacyMissionDataMigration();
      registerScopeDataMigration();
      registerSalienceDataMigration();
      const migrationIds = [
        KNOWLEDGE_GRAPH_MIGRATION_ID,
        LEGACY_MISSION_MIGRATION_ID,
        SCOPE_DATA_MIGRATION_ID,
        SALIENCE_DATA_MIGRATION_ID,
      ];
      expect(listRegisteredDataMigrations()).toEqual(migrationIds);

      // 1. First boot.
      await quietly(() => runDatabaseMigrations(db.asDb()));

      const knowledgeNode = await db.collection('knowledge_nodes').findOne({ id: 'n-legacy' });
      expect(knowledgeNode).toMatchObject({
        id: 'n-legacy',
        legacy_source: 'memory_nodes',
      });

      const relationship = await db.collection('knowledge_relationships').findOne({
        from_id: 'n-legacy',
        to_id: 'n-other',
        relationship_type: 'relates',
      });
      expect(relationship).toMatchObject({
        from_id: 'n-legacy',
        to_id: 'n-other',
        relationship_type: 'relates',
        legacy_source: 'memory_edges',
      });

      const missionState = await db
        .collection('mission_states')
        .findOne({ mission_id: 'm-legacy' });
      expect(missionState).toMatchObject({
        mission_id: 'm-legacy',
        title: 'Legacy goal',
        status: 'active',
      });
      expect((missionState!.objectives as Array<Record<string, unknown>>)[0].id).toBe('t1');

      const sfAnon = await db.collection('semantic_facts').findOne({ _id: 'sf-anon' });
      expect(sfAnon!.user_id).toBe(DEFAULT_USER_ID);
      const evAnon = await db.collection('episodic_events').findOne({ _id: 'ev-anon' });
      expect(evAnon!.user_id).toBe(DEFAULT_USER_ID);
      expect(await db.collection('episodic_events').findOne({ _id: 'ev-1' })).toEqual(
        ORIGINAL_EV_1,
      );

      const scopeSetting = await db.collection('system_settings').findOne({ _id: 'set-scope' });
      expect(scopeSetting).toMatchObject({
        mode: 'personal',
        shared_id: null,
        hybrid_visible_user_ids: ['a'],
      });

      const aliceSalience = await db
        .collection('salience_inputs')
        .find({ user_id: 'alice' })
        .toArray();
      expect(aliceSalience.length).toBeGreaterThan(0);
      expect(aliceSalience.some((row) => row.kind === 'salience_input')).toBe(true);

      const ledgerRows = await db.collection(DATA_MIGRATIONS_COLLECTION).find({}).toArray();
      expect(ledgerRows.map((row) => row._id as string).sort()).toEqual(
        [...migrationIds].sort(),
      );
      const reports = new Map<string, Record<string, any>>();
      for (const row of ledgerRows) {
        expect(row.applied_at).toBeDefined();
        expect(row.report).toBeDefined();
        expect(row.report.details).toBeDefined();
        expect(row.report.scanned).toBe(
          row.report.migrated + row.report.skipped + row.report.conflicts,
        );
        reports.set(row._id as string, row.report);
      }
      const salienceInsertedIds = reports.get(SALIENCE_DATA_MIGRATION_ID)!.details!
        .inserted_ids as string[];
      expect(Array.isArray(salienceInsertedIds)).toBe(true);
      expect(salienceInsertedIds.length).toBeGreaterThan(0);

      // Capture post-boot-1 state for idempotency comparisons.
      const countsBefore = {
        knowledge_nodes: await db.collection('knowledge_nodes').countDocuments(),
        knowledge_relationships: await db
          .collection('knowledge_relationships')
          .countDocuments(),
        mission_states: await db.collection('mission_states').countDocuments(),
        salience_inputs: await db.collection('salience_inputs').countDocuments(),
      };
      const factsBefore = await db.collection('semantic_facts').find({}).toArray();
      const eventsBefore = await db.collection('episodic_events').find({}).toArray();
      const settingsBefore = await db.collection('system_settings').find({}).toArray();

      // 2. Second boot: idempotent.
      await quietly(() => runDatabaseMigrations(db.asDb()));

      const secondLedger = await db.collection(DATA_MIGRATIONS_COLLECTION).find({}).toArray();
      expect(secondLedger.map((row) => row._id as string).sort()).toEqual(
        [...migrationIds].sort(),
      );
      expect(await db.collection('knowledge_nodes').countDocuments()).toBe(
        countsBefore.knowledge_nodes,
      );
      expect(await db.collection('knowledge_relationships').countDocuments()).toBe(
        countsBefore.knowledge_relationships,
      );
      expect(await db.collection('mission_states').countDocuments()).toBe(
        countsBefore.mission_states,
      );
      expect(await db.collection('salience_inputs').countDocuments()).toBe(
        countsBefore.salience_inputs,
      );
      expect(await db.collection('semantic_facts').find({}).toArray()).toEqual(factsBefore);
      expect(await db.collection('episodic_events').find({}).toArray()).toEqual(eventsBefore);
      expect(await db.collection('system_settings').find({}).toArray()).toEqual(settingsBefore);

      // 3. Reverse all four.
      for (const id of migrationIds) {
        const reversed = await reverseRegisteredDataMigration(db.asDb(), id);
        expect(reversed.id).toBe(id);
        expect(reversed.status).toBe('reverted');
      }

      expect(
        await db
          .collection('knowledge_nodes')
          .countDocuments({ legacy_source: 'memory_nodes' }),
      ).toBe(0);
      expect(
        await db
          .collection('knowledge_relationships')
          .countDocuments({ legacy_source: 'memory_edges' }),
      ).toBe(0);
      expect(await db.collection('mission_states').countDocuments()).toBe(0);
      for (const inputId of salienceInsertedIds) {
        expect(
          await db.collection('salience_inputs').findOne({ input_id: inputId }),
        ).toBeNull();
      }
      expect(await db.collection('salience_inputs').countDocuments()).toBe(0);

      const restoredFact = await db.collection('semantic_facts').findOne({ _id: 'sf-anon' });
      expect(restoredFact).toEqual(ORIGINAL_SF_ANON);
      expect(Object.prototype.hasOwnProperty.call(restoredFact, 'user_id')).toBe(false);

      const restoredEvent = await db.collection('episodic_events').findOne({ _id: 'ev-anon' });
      expect(restoredEvent).toEqual(ORIGINAL_EV_ANON);
      expect(Object.prototype.hasOwnProperty.call(restoredEvent, 'user_id')).toBe(false);

      expect(await db.collection('system_settings').findOne({ _id: 'set-scope' })).toEqual(
        ORIGINAL_SETTINGS,
      );
      expect(await db.collection('episodic_events').findOne({ _id: 'ev-1' })).toEqual(
        ORIGINAL_EV_1,
      );

      expect(await db.collection('memory_nodes').find({}).toArray()).toEqual([
        ORIGINAL_MEMORY_NODE,
      ]);
      expect(await db.collection('memory_edges').find({}).toArray()).toEqual([
        ORIGINAL_MEMORY_EDGE,
      ]);
      expect(await db.collection('memory_missions').find({}).toArray()).toEqual([
        ORIGINAL_MEMORY_MISSION,
      ]);

      expect(await db.collection(DATA_MIGRATIONS_COLLECTION).countDocuments()).toBe(0);
      const leftoverSnapshots = await db
        .collection(MIGRATION_SNAPSHOTS_COLLECTION)
        .find({ migration_id: { $in: migrationIds } })
        .toArray();
      expect(leftoverSnapshots).toHaveLength(0);
      expect(await db.collection(MIGRATION_SNAPSHOTS_COLLECTION).countDocuments()).toBe(0);

      // 4. Final boot re-applies all four after the rollback.
      await quietly(() => runDatabaseMigrations(db.asDb()));

      const reappliedLedger = await db.collection(DATA_MIGRATIONS_COLLECTION).find({}).toArray();
      expect(reappliedLedger.map((row) => row._id as string).sort()).toEqual(
        [...migrationIds].sort(),
      );
      expect(
        await db.collection('knowledge_nodes').findOne({
          id: 'n-legacy',
          legacy_source: 'memory_nodes',
        }),
      ).not.toBeNull();
      expect(
        await db.collection('knowledge_relationships').findOne({
          from_id: 'n-legacy',
          to_id: 'n-other',
          relationship_type: 'relates',
          legacy_source: 'memory_edges',
        }),
      ).not.toBeNull();
      expect(
        await db.collection('mission_states').findOne({ mission_id: 'm-legacy' }),
      ).not.toBeNull();
      const reappliedSalience = await db
        .collection('salience_inputs')
        .find({ user_id: 'alice' })
        .toArray();
      expect(reappliedSalience.some((row) => row.kind === 'salience_input')).toBe(true);
      expect((await db.collection('semantic_facts').findOne({ _id: 'sf-anon' }))!.user_id).toBe(
        DEFAULT_USER_ID,
      );
    },
    60000,
  );
});
