/**
 * F4.11 — legacy `memory_missions` are adopted into `mission_states` on first
 * cognitive-plane access (K22, part 1).
 *
 * `get_mission_state` and `resume_mission` try the unified store first; when a
 * mission is absent there, a visible legacy `memory_missions` record is adapted
 * into `mission_states` (authority 'B', version 1) and a durable
 * `mission.adopted` event is emitted. Adoption is idempotent, race-safe, and
 * respects the visibility gate (trusted caller, legacy owner, or shared_id).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.COGNITIVE_CONTROL_ENABLED = 'write';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { handleCognitiveTool } from '../../src/services/mission-cognition/mcp-tools.js';
import { adoptLegacyMissionForCaller } from '../../src/services/mission-cognition/adapter.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const FAKE_DB = new FakeDb();
const DB = FAKE_DB.asDb();

function txt(result: { type: string; text: string }[]): string {
  return result.map(r => r.text).join('\n');
}

function parseState(result: { type: string; text: string }[]): any {
  const m = /```json\n([\s\S]*?)\n```/.exec(txt(result));
  if (!m) throw new Error('could not parse mission state: ' + txt(result).slice(0, 200));
  return JSON.parse(m[1]);
}

afterEach(() => FAKE_DB.reset());

async function seedLegacy(overrides: Record<string, unknown> = {}): Promise<void> {
  await FAKE_DB.collection('memory_missions').insertOne({
    _id: 'legacy_mission_1',
    user_id: 'agent-a',
    status: 'ACTIVE',
    meta_goal: 'Ship the legacy bridge',
    task_tree: [
      { id: 't1', description: 'Wire adoption', status: 'PENDING' },
      { id: 't2', description: 'Verify events', status: 'IN_PROGRESS' },
    ],
    ...overrides,
  });
}

describe('legacy mission adoption on first cognitive-plane access', () => {
  it('adopts a legacy memory_missions record on first get_mission_state and emits mission.adopted', async () => {
    await seedLegacy();

    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'agent-a', trusted: false },
    );
    const state = parseState(res);
    expect(state.mission_id).toBe('legacy_mission_1');
    expect(state.title).toBe('Ship the legacy bridge');
    expect(state.intent).toBe('Ship the legacy bridge');
    expect(state.authority_class).toBe('B');
    expect(state.version).toBe(1);
    expect(state.owner_id).toBe('agent-a');
    expect(state.status).toBe('active');
    expect(state.objectives).toHaveLength(2);
    expect(state.objectives[0]).toMatchObject({ id: 't1', description: 'Wire adoption', status: 'pending' });
    expect(state.objectives[1]).toMatchObject({ id: 't2', status: 'in_progress', owner_id: 'agent-a' });

    const states = FAKE_DB.collection('mission_states').docs;
    expect(states).toHaveLength(1);
    expect(states[0].mission_id).toBe('legacy_mission_1');

    const events = FAKE_DB.collection('mission_events').docs;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      mission_id: 'legacy_mission_1',
      event_type: 'mission.adopted',
      version: 1,
      summary: 'legacy mission adopted into mission_states',
    });
  });

  it('is idempotent: a second access returns the same state and writes nothing new', async () => {
    await seedLegacy();
    const caller: CallerIdentity = { user_id: 'agent-a', trusted: false };

    const first = parseState(await handleCognitiveTool('get_mission_state', { mission_id: 'legacy_mission_1' }, caller));
    const second = parseState(await handleCognitiveTool('get_mission_state', { mission_id: 'legacy_mission_1' }, caller));

    expect(second).toEqual(first);
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(1);
  });

  it('never overwrites an existing unified mission_states row with a conflicting legacy doc', async () => {
    await FAKE_DB.collection('mission_states').insertOne({
      schema_version: '1.0',
      mission_id: 'legacy_mission_1',
      version: 4,
      title: 'Unified store wins',
      intent: 'Unified store wins',
      status: 'active',
      owner_id: 'agent-a',
      success_criteria: [],
      authority_class: 'B',
      objectives: [],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await seedLegacy({ meta_goal: 'Conflicting legacy goal' });

    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'agent-a', trusted: false },
    );
    const state = parseState(res);
    expect(state.title).toBe('Unified store wins');
    expect(state.version).toBe(4);
    expect(txt(res)).not.toContain('Conflicting legacy goal');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_states').docs[0].title).toBe('Unified store wins');
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('denies an untrusted non-owner of a private legacy mission and writes nothing', async () => {
    await seedLegacy();

    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'other-agent', trusted: false },
    );
    expect(txt(res)).toContain('Not authorized for mission legacy_mission_1');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(0);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('a trusted caller adopts on behalf of the legacy owner', async () => {
    await seedLegacy();

    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'operator-human', trusted: true },
    );
    const state = parseState(res);
    expect(state.owner_id).toBe('agent-a');
    expect(state.mission_id).toBe('legacy_mission_1');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(1);
  });

  it('a legacy mission carrying a shared_id is adoptable by an untrusted other caller', async () => {
    await seedLegacy({ shared_id: 'team-x' });

    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'other-agent', trusted: false },
    );
    const state = parseState(res);
    expect(state.mission_id).toBe('legacy_mission_1');
    expect(state.shared_id).toBe('team-x');
    expect(state.owner_id).toBe('agent-a');
    const rows = FAKE_DB.collection('mission_states').docs;
    expect(rows).toHaveLength(1);
    expect(rows[0].owner_id).toBe('agent-a');
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(1);
  });

  it('an unknown mission id still returns Mission state not found and writes nothing', async () => {
    const res = await handleCognitiveTool(
      'get_mission_state',
      { mission_id: 'does_not_exist' },
      { user_id: 'operator-human', trusted: true },
    );
    expect(txt(res)).toContain('Mission state not found: does_not_exist');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(0);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('resume_mission adopts an adoptable legacy mission first and returns a report', async () => {
    await seedLegacy();

    const res = await handleCognitiveTool(
      'resume_mission',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'agent-a', trusted: false },
    );
    const out = txt(res);
    expect(out).not.toContain('Not authorized for mission');
    expect(out).not.toContain('Mission state not found');
    expect(out).toContain('Ship the legacy bridge');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_states').docs[0].mission_id).toBe('legacy_mission_1');
    const events = FAKE_DB.collection('mission_events').docs;
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe('mission.adopted');
  });

  it('resume_mission still denies an invisible legacy mission and writes nothing', async () => {
    await seedLegacy();

    const res = await handleCognitiveTool(
      'resume_mission',
      { mission_id: 'legacy_mission_1' },
      { user_id: 'other-agent', trusted: false },
    );
    expect(txt(res)).toContain('Not authorized for mission legacy_mission_1');
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(0);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });
});

describe('adoptLegacyMissionForCaller (adapter unit)', () => {
  const owner: { user_id: string; trusted: boolean } = { user_id: 'agent-a', trusted: false };
  const stranger: { user_id: string; trusted: boolean } = { user_id: 'other-agent', trusted: false };

  it('returns null for a missing legacy mission and writes nothing', async () => {
    const out = await adoptLegacyMissionForCaller(DB, 'no_such_mission', { user_id: 'operator', trusted: true });
    expect(out).toBeNull();
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(0);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('returns null for an invisible legacy mission and writes nothing', async () => {
    await seedLegacy();
    const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', stranger);
    expect(out).toBeNull();
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(0);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('returns the existing unified state when present without writing or emitting', async () => {
    await FAKE_DB.collection('mission_states').insertOne({
      mission_id: 'legacy_mission_1',
      title: 'Already unified',
      version: 2,
      owner_id: 'agent-a',
    });
    const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', owner);
    expect(out?.title).toBe('Already unified');
    expect(out?.version).toBe(2);
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('maps a legacy record stored with `id` rather than `_id`', async () => {
    await FAKE_DB.collection('memory_missions').insertOne({
      id: 'legacy_id_shape',
      user_id: 'agent-a',
      status: 'PAUSED',
      meta_goal: 'id-shaped legacy mission',
      task_tree: [{ id: 't1', description: 'Next step', status: 'PENDING' }],
    });
    const out = await adoptLegacyMissionForCaller(DB, 'legacy_id_shape', owner);
    expect(out).not.toBeNull();
    expect(out?.mission_id).toBe('legacy_id_shape');
    expect(out?.title).toBe('id-shaped legacy mission');
    expect(out?.status).toBe('paused');
    expect(out?.authority_class).toBe('B');
    expect(out?.version).toBe(1);
    expect(out?.objectives.map(o => o.id)).toEqual(['t1']);
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(1);
  });

  it('is race-safe: on a duplicate-key error it returns the existing row and emits no second event', async () => {
    for (const error of [
      new Error('E11000 duplicate key on mission_states mission_id'),
      Object.assign(new Error('duplicate key'), { code: 11000 }),
    ]) {
      FAKE_DB.reset();
      await seedLegacy();
      const states = FAKE_DB.collection('mission_states');
      const original = states.insertOne.bind(states);
      states.insertOne = async (doc: any) => {
        await original({ ...doc, title: 'Racing winner', version: 7 });
        throw error;
      };
      try {
        const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', owner);
        expect(out?.title).toBe('Racing winner');
        expect(out?.version).toBe(7);
      } finally {
        states.insertOne = original;
      }
      expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
      expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
    }
  });

  it('does not undo or throw when the event rail fails after the insert', async () => {
    await seedLegacy();
    const events = FAKE_DB.collection('mission_events');
    events.insertOne = async () => { throw new Error('event rail unavailable'); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', owner);
      expect(out?.mission_id).toBe('legacy_mission_1');
    } finally {
      warn.mockRestore();
    }
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_states').docs[0].mission_id).toBe('legacy_mission_1');
    expect(events.docs).toHaveLength(0);
  });
});
