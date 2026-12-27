import { describe, it, expect, beforeEach } from 'vitest';
import { FakeDb } from '../helpers/fake-mongo.js';
import { adoptLegacyMissionForCaller } from '../../src/services/mission-cognition/adapter.js';

const FAKE_DB = new FakeDb();
const DB = FAKE_DB.asDb();

beforeEach(() => FAKE_DB.reset());

describe('security rescan — legacy adoption existing-state fast path is caller-scoped', () => {
  it('returns null for an existing private mission state owned by another identity', async () => {
    await FAKE_DB.collection('mission_states').insertOne({
      mission_id: 'legacy_mission_1',
      owner_id: 'agent-victim',
      title: 'Private victim mission',
      version: 1,
    });
    await FAKE_DB.collection('memory_missions').insertOne({
      _id: 'legacy_mission_1',
      user_id: 'agent-victim',
      meta_goal: 'Private victim mission',
      status: 'ACTIVE',
    });

    const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', {
      user_id: 'attacker',
      trusted: false,
    });
    expect(out).toBeNull();
    expect(FAKE_DB.collection('mission_states').docs).toHaveLength(1);
    expect(FAKE_DB.collection('mission_events').docs).toHaveLength(0);
  });

  it('still returns the existing state to its owner and to a trusted operator', async () => {
    await FAKE_DB.collection('mission_states').insertOne({
      mission_id: 'legacy_mission_1',
      owner_id: 'agent-a',
      title: 'Owned mission',
      version: 2,
    });

    const owner = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', {
      user_id: 'agent-a',
      trusted: false,
    });
    expect(owner?.title).toBe('Owned mission');

    const operator = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', {
      user_id: 'operator',
      trusted: true,
    });
    expect(operator?.version).toBe(2);
  });

  it('returns an existing shared mission state to other team identities', async () => {
    await FAKE_DB.collection('mission_states').insertOne({
      mission_id: 'legacy_mission_1',
      owner_id: 'agent-a',
      shared_id: 'team-x',
      title: 'Shared mission',
      version: 1,
    });

    const out = await adoptLegacyMissionForCaller(DB, 'legacy_mission_1', {
      user_id: 'agent-b',
      trusted: false,
    });
    expect(out?.title).toBe('Shared mission');
  });
});
