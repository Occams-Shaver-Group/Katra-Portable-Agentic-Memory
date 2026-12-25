/**
 * Unit tests: Cognition scheduler autonomous runner (F4.7, K11).
 *
 * The scheduler was only ever invoked from MCP tool handlers, so no loop ever
 * ranked `cognitive_work_items` unless a human called a tool. These tests pin
 * the deterministic pass: mode-off and kill-switch are write-free no-ops,
 * shadow/recommend record one decision per active mission without touching
 * real allocation, one failing mission never stops the pass, and
 * BackgroundProcessor.sweepMissionTriggers is the autonomous caller.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Hermetic: the advisory event rail points at a dead port and redis is disabled.
process.env.REDIS_URL = 'redis://127.0.0.1:6399';

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis disabled in unit tests');
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { runCognitionSchedulerPass } from '../../src/services/mission-cognition/scheduler-runner.js';
import { resetRuntimeSchedulerMode } from '../../src/services/mission-cognition/scheduler-mode.js';
import { BackgroundProcessor } from '../../src/services/processing/background-processor.js';

const FAKE_DB = new FakeDb();
const db = FAKE_DB.asDb();

const ORIGINAL_MODE = process.env.COGNITIVE_SCHEDULER_MODE;
const ORIGINAL_KILL = process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;

function restoreEnv(): void {
  if (ORIGINAL_MODE === undefined) delete process.env.COGNITIVE_SCHEDULER_MODE;
  else process.env.COGNITIVE_SCHEDULER_MODE = ORIGINAL_MODE;
  if (ORIGINAL_KILL === undefined) delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
  else process.env.COGNITIVE_ACTIVATION_KILL_SWITCH = ORIGINAL_KILL;
}

let seeded = 0;

function seedMission(id: string, overrides: Record<string, any> = {}): void {
  const now = new Date().toISOString();
  FAKE_DB.collection('mission_states').docs.push({
    schema_version: '1.0',
    mission_id: id,
    version: 1,
    title: `Mission ${id}`,
    intent: 'test',
    status: 'active',
    owner_id: 'agent-a',
    success_criteria: [{ id: 'c1', description: 'criterion', status: 'unmet' }],
    authority_class: 'B',
    objectives: [
      { id: 'o1', description: 'Objective one', status: 'pending', owner_id: 'agent-a', dependency_ids: [] },
    ],
    created_at: now,
    updated_at: now,
    ...overrides,
  });
}

function seedAcceptedHypothesis(missionId: string, authorId = 'agent-a'): void {
  seeded += 1;
  FAKE_DB.collection('epistemic_entries').docs.push({
    entry_id: `h_${missionId}_${seeded}`,
    mission_id: missionId,
    entry_type: 'hypothesis',
    status: 'accepted',
    statement: 'hypothesis',
    author_id: authorId,
    created_at: new Date().toISOString(),
  });
}

function seedAgents(): void {
  FAKE_DB.collection('system_settings').docs.push({
    key: 'client_keys',
    value: { a: { user_id: 'agent-a' }, b: { user_id: 'agent-b' } },
  });
}

function snapshotDocs(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, col] of FAKE_DB.collections.entries()) {
    out[name] = JSON.stringify(col.docs);
  }
  return out;
}

beforeEach(() => {
  delete process.env.COGNITIVE_SCHEDULER_MODE;
  delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
  resetRuntimeSchedulerMode();
});

afterEach(() => {
  FAKE_DB.reset();
  seeded = 0;
  resetRuntimeSchedulerMode();
  restoreEnv();
  vi.restoreAllMocks();
});

describe('runCognitionSchedulerPass — disabled modes write nothing', () => {
  it('returns the mode_off skip result without reading or writing when env is unset', async () => {
    seedMission('m_off');
    seedAcceptedHypothesis('m_off');
    const decisions = FAKE_DB.collection('scheduler_decisions');
    const items = FAKE_DB.collection('cognitive_work_items');
    const runner = vi.fn(async () => undefined);
    const collectionSpy = vi.spyOn(FAKE_DB, 'collection');

    const result = await runCognitionSchedulerPass(db, { runner });

    expect(result).toEqual({
      mode: 'off',
      skipped_reason: 'mode_off',
      missions_scanned: 0,
      missions_ranked: 0,
      decisions_recorded: 0,
      errors: [],
    });
    expect(collectionSpy).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(decisions.docs).toHaveLength(0);
    expect(items.docs).toHaveLength(0);
  });

  it('returns the same write-free result when the mode is explicitly off', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'off';
    seedMission('m_off_explicit');
    const decisions = FAKE_DB.collection('scheduler_decisions');
    const runner = vi.fn(async () => undefined);
    const collectionSpy = vi.spyOn(FAKE_DB, 'collection');

    const result = await runCognitionSchedulerPass(db, { runner });

    expect(result).toEqual({
      mode: 'off',
      skipped_reason: 'mode_off',
      missions_scanned: 0,
      missions_ranked: 0,
      decisions_recorded: 0,
      errors: [],
    });
    expect(collectionSpy).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(decisions.docs).toHaveLength(0);
  });

  it('the kill switch forces mode_off and writes nothing even under COGNITIVE_SCHEDULER_MODE=shadow', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
    process.env.COGNITIVE_ACTIVATION_KILL_SWITCH = '1';
    seedMission('m_killed');
    seedAcceptedHypothesis('m_killed');
    const decisions = FAKE_DB.collection('scheduler_decisions');
    const items = FAKE_DB.collection('cognitive_work_items');
    const runner = vi.fn(async () => undefined);
    const collectionSpy = vi.spyOn(FAKE_DB, 'collection');

    const result = await runCognitionSchedulerPass(db, { runner });

    expect(result).toEqual({
      mode: 'off',
      skipped_reason: 'mode_off',
      missions_scanned: 0,
      missions_ranked: 0,
      decisions_recorded: 0,
      errors: [],
    });
    expect(collectionSpy).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(decisions.docs).toHaveLength(0);
    expect(items.docs).toHaveLength(0);
  });
});

describe('runCognitionSchedulerPass — shadow mode', () => {
  it('scans active missions only, records a decision, creates work items, and dedupes the queue on a second pass', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
    seedMission('m_active');
    seedAcceptedHypothesis('m_active');
    seedAgents();
    seedMission('m_done', { status: 'completed' });

    const first = await runCognitionSchedulerPass(db);

    expect(first).toEqual({
      mode: 'shadow',
      skipped_reason: null,
      missions_scanned: 1,
      missions_ranked: 1,
      decisions_recorded: 1,
      errors: [],
    });

    const decisions = FAKE_DB.collection('scheduler_decisions').docs;
    expect(decisions).toHaveLength(1);
    expect(decisions[0].mission_id).toBe('m_active');
    expect(decisions[0].scheduler_mode).toBe('shadow');
    expect(decisions[0].recommended_was_acted_on).toBe(false);

    const items = FAKE_DB.collection('cognitive_work_items').docs;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.mission_id === 'm_active')).toBe(true);
    expect(items.map((item) => item.trigger)).toContain('open_objective');
    // The completed mission was never scanned and produced no work.
    expect(items.some((item) => item.mission_id === 'm_done')).toBe(false);

    const second = await runCognitionSchedulerPass(db);

    expect(second).toEqual({
      mode: 'shadow',
      skipped_reason: null,
      missions_scanned: 1,
      missions_ranked: 1,
      decisions_recorded: 1,
      errors: [],
    });
    // A second decision is recorded; the work queue is deduped.
    expect(FAKE_DB.collection('scheduler_decisions').docs).toHaveLength(2);
    expect(FAKE_DB.collection('scheduler_decisions').docs.every((d) => d.mission_id === 'm_active')).toBe(true);
    expect(FAKE_DB.collection('cognitive_work_items').docs).toHaveLength(items.length);
  });

  it('orders missions by mission_id ascending and honours limit', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
    seedMission('m_c');
    seedMission('m_a');
    seedMission('m_b');
    const calls: string[] = [];
    const runner = async (missionId: string) => {
      calls.push(missionId);
    };

    const capped = await runCognitionSchedulerPass(db, { limit: 2, runner });

    expect(calls).toEqual(['m_a', 'm_b']);
    expect(capped.missions_scanned).toBe(2);
    expect(capped.missions_ranked).toBe(2);
    expect(capped.decisions_recorded).toBe(2);
  });
});

describe('runCognitionSchedulerPass — recommend mode', () => {
  it('records recommend-mode decisions and leaves real allocation untouched', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'recommend';
    seedMission('m_rec');
    seedAcceptedHypothesis('m_rec');
    seedAgents();
    const before = snapshotDocs();

    const result = await runCognitionSchedulerPass(db);

    expect(result).toEqual({
      mode: 'recommend',
      skipped_reason: null,
      missions_scanned: 1,
      missions_ranked: 1,
      decisions_recorded: 1,
      errors: [],
    });

    const decisions = FAKE_DB.collection('scheduler_decisions').docs;
    expect(decisions).toHaveLength(1);
    expect(decisions[0].scheduler_mode).toBe('recommend');
    expect(decisions[0].recommended_was_acted_on).toBe(false);

    const after = snapshotDocs();
    // Pre-existing state (mission, ledger, client keys) is untouched: no real
    // allocation was changed by the pass.
    for (const [name, docs] of Object.entries(before)) {
      expect(after[name]).toBe(docs);
    }
    const allowedNew = new Set(['scheduler_decisions', 'cognitive_work_items', 'activation_ledger']);
    const newlyPopulated = Object.entries(after)
      .filter(([name, docs]) => !(name in before) && docs !== '[]')
      .map(([name]) => name)
      .sort();
    expect(newlyPopulated.filter((name) => !allowedNew.has(name))).toEqual([]);
    expect(newlyPopulated).toContain('scheduler_decisions');
    expect(newlyPopulated).toContain('cognitive_work_items');
  });
});

describe('runCognitionSchedulerPass — error isolation', () => {
  it('records a failing mission in errors and continues with the rest', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
    seedMission('m_broken');
    seedMission('m_ok');
    const calls: string[] = [];
    const runner = vi.fn(async (missionId: string) => {
      calls.push(missionId);
      if (missionId === 'm_broken') throw new Error('runner exploded');
      return { ok: true };
    });

    const result = await runCognitionSchedulerPass(db, { runner });

    expect(calls).toEqual(['m_broken', 'm_ok']);
    expect(result).toEqual({
      mode: 'shadow',
      skipped_reason: null,
      missions_scanned: 2,
      missions_ranked: 1,
      decisions_recorded: 1,
      errors: [{ mission_id: 'm_broken', error: 'runner exploded' }],
    });
    expect(FAKE_DB.collection('scheduler_decisions').docs).toHaveLength(0);
  });
});

describe('autonomous caller — BackgroundProcessor.sweepMissionTriggers', () => {
  it('records a scheduler decision for the active mission when the mode is shadow', async () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
    seedMission('m_loop');
    seedAcceptedHypothesis('m_loop');
    seedAgents();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const proc = BackgroundProcessor.get_instance();
    await expect(proc.sweepMissionTriggers()).resolves.toBeUndefined();

    const decisions = FAKE_DB.collection('scheduler_decisions').docs;
    expect(decisions).toHaveLength(1);
    expect(decisions[0].mission_id).toBe('m_loop');
    expect(decisions[0].scheduler_mode).toBe('shadow');
    expect(FAKE_DB.collection('cognitive_work_items').docs.length).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledWith(
      '🧭 cognition scheduler (shadow): 1/1 mission(s) ranked, 1 decision(s)',
    );
  });

  it('records no scheduler decision and creates no work items when the mode is off', async () => {
    seedMission('m_loop_off');
    seedAcceptedHypothesis('m_loop_off');
    const decisions = FAKE_DB.collection('scheduler_decisions');
    const items = FAKE_DB.collection('cognitive_work_items');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const proc = BackgroundProcessor.get_instance();
    await expect(proc.sweepMissionTriggers()).resolves.toBeUndefined();

    expect(decisions.docs).toHaveLength(0);
    expect(items.docs).toHaveLength(0);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('🧭 cognition scheduler'));
  });
});
