/**
 * Mission trigger sweep → durable mission event rail (K21).
 *
 * The sweep used to be a write-only dead end: it persisted a `trigger_sweeps`
 * snapshot that nothing read. These tests pin the emission of `trigger.fired`
 * mission events for fired triggers, the cross-sweep dedupe signature, and the
 * failure isolation that keeps a broken rail from costing the sweep.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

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
import { sweepActiveMissions } from '../../src/services/mission-cognition/mission-trigger-sweep.js';

const FAKE_DB = new FakeDb();
const db = FAKE_DB.asDb();

const NOW = Date.parse('2026-10-23T20:00:00.000Z');
const DAY = 86400000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

function seedMission(id: string, overrides: Record<string, any> = {}): void {
  FAKE_DB.collection('mission_states').docs.push({
    schema_version: '1.0',
    mission_id: id,
    version: 3,
    title: id,
    intent: 'test',
    status: 'active',
    owner_id: 'agent-a',
    success_criteria: [],
    authority_class: 'B',
    created_at: ago(40),
    updated_at: ago(30),
    ...overrides,
  });
}

function seedDelta(missionId: string, daysAgo: number, status = 'accepted'): void {
  FAKE_DB.collection('state_deltas').docs.push({
    delta_id: `d_${missionId}_${daysAgo}`,
    mission_id: missionId,
    status,
    created_at: ago(daysAgo),
    applied_at: status === 'accepted' ? ago(daysAgo) : undefined,
  });
}

function seedEntry(missionId: string, entry: Record<string, any>): void {
  FAKE_DB.collection('epistemic_entries').docs.push({
    mission_id: missionId,
    status: 'accepted',
    author_id: 'agent-a',
    confidence: 0.5,
    created_at: ago(20),
    updated_at: ago(20),
    ...entry,
  });
}

const events = () => FAKE_DB.collection('mission_events').docs;
const sweeps = () => FAKE_DB.collection('trigger_sweeps').docs;

afterEach(() => {
  FAKE_DB.reset();
  delete process.env.MISSION_STALL_DAYS;
});

describe('sweep emission to the mission event rail', () => {
  it('emits exactly one trigger.fired event for a stalled mission and records the count', async () => {
    seedMission('m_stalled');
    seedDelta('m_stalled', 30);

    const record = await sweepActiveMissions(db, { now: NOW });

    expect(record.events_emitted).toBe(1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mission_id: 'm_stalled',
      event_type: 'trigger.fired',
      version: 3,
      summary: '1 trigger(s) fired: mission_stalled',
    });
    expect(typeof events()[0].event_id).toBe('string');
    expect(typeof events()[0].created_at).toBe('string');

    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0].events_emitted).toBe(1);
    expect(sweeps()[0].sweep_id).toBe(record.sweep_id);
  });

  it('does not emit again on a nearby sweep when the fired-trigger signature is unchanged', async () => {
    seedMission('m_stalled');
    seedDelta('m_stalled', 30);

    const first = await sweepActiveMissions(db, { now: NOW });
    expect(first.events_emitted).toBe(1);
    expect(events()).toHaveLength(1);

    const second = await sweepActiveMissions(db, { now: NOW + 60_000 });
    expect(second.events_emitted).toBe(0);
    expect(events()).toHaveLength(1);
    expect(sweeps()).toHaveLength(2);
    expect(sweeps()[1].events_emitted).toBe(0);
  });

  it('emits again when the fired-trigger signature changes', async () => {
    seedMission('m_stalled');
    seedDelta('m_stalled', 30);
    await sweepActiveMissions(db, { now: NOW });
    expect(events()).toHaveLength(1);

    seedEntry('m_stalled', {
      entry_id: 'ct1',
      entry_type: 'contradiction',
      status: 'active',
      statement: 'a critic objects to the plan',
    });

    const changed = await sweepActiveMissions(db, { now: NOW + 60_000 });
    expect(changed.events_emitted).toBe(1);
    expect(events()).toHaveLength(2);
    expect(events()[1]).toMatchObject({
      mission_id: 'm_stalled',
      event_type: 'trigger.fired',
      version: 3,
      summary: '2 trigger(s) fired: critic_disagreement, mission_stalled',
    });
    expect(sweeps()[1].events_emitted).toBe(1);
  });

  it('emits for a mission that was not stalled on the earlier sweep', async () => {
    seedMission('m_fresh', { created_at: ago(1), updated_at: ago(1) });
    seedDelta('m_fresh', 1);

    const first = await sweepActiveMissions(db, { now: NOW });
    expect(first.events_emitted).toBe(0);
    expect(events()).toHaveLength(0);

    const second = await sweepActiveMissions(db, { now: NOW + 20 * DAY });
    expect(second.events_emitted).toBe(1);
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      mission_id: 'm_fresh',
      event_type: 'trigger.fired',
      version: 3,
      summary: '1 trigger(s) fired: mission_stalled',
    });
  });

  it('de-duplicates per mission: a newly stalled mission emits while an announced one stays quiet', async () => {
    seedMission('m_one');
    seedDelta('m_one', 30);
    await sweepActiveMissions(db, { now: NOW });
    expect(events()).toHaveLength(1);

    seedMission('m_two');
    seedDelta('m_two', 30);
    const second = await sweepActiveMissions(db, { now: NOW + 60_000 });
    expect(second.events_emitted).toBe(1);
    expect(events().map(e => e.mission_id)).toEqual(['m_one', 'm_two']);
  });

  it('emits nothing for a mission with zero fired triggers', async () => {
    seedMission('m_moving');
    seedDelta('m_moving', 1);

    const record = await sweepActiveMissions(db, { now: NOW });
    expect(record.missions_with_triggers).toBe(0);
    expect(record.events_emitted).toBe(0);
    expect(events()).toHaveLength(0);
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0].events_emitted).toBe(0);
  });

  it('collapses multiple fired triggers into ONE event with distinct names sorted alphabetically', async () => {
    seedMission('m_many');
    seedDelta('m_many', 30);
    seedEntry('m_many', {
      entry_id: 'ct1',
      entry_type: 'contradiction',
      status: 'active',
      statement: 'one critic objects',
    });
    seedEntry('m_many', {
      entry_id: 'ct2',
      entry_type: 'contradiction',
      status: 'active',
      statement: 'another critic objects',
    });
    seedEntry('m_many', {
      entry_id: 'ev1',
      entry_type: 'evidence',
      status: 'accepted',
      statement: 'contrary evidence',
      evidence_against: ['ct1'],
    });

    const record = await sweepActiveMissions(db, { now: NOW });
    expect(record.events_emitted).toBe(1);
    expect(events()).toHaveLength(1);
    // 4 fired triggers across 3 distinct names (two critic_disagreement hits).
    expect(events()[0].summary).toBe(
      '4 trigger(s) fired: critic_disagreement, material_contradictory_evidence, mission_stalled',
    );
  });

  it('persist:false writes neither trigger_sweeps nor mission_events and reports events_emitted 0', async () => {
    seedMission('m_stalled');
    seedDelta('m_stalled', 30);

    const record = await sweepActiveMissions(db, { now: NOW, persist: false });
    expect(record.missions_with_triggers).toBe(1);
    expect(record.events_emitted).toBe(0);
    expect(sweeps()).toHaveLength(0);
    expect(events()).toHaveLength(0);
  });

  it('records an emission failure on the sweep without failing it or losing other events', async () => {
    seedMission('m_bad');
    seedDelta('m_bad', 30);
    seedMission('m_good');
    seedDelta('m_good', 30);

    const collection = FAKE_DB.collection('mission_events');
    const insertOne = collection.insertOne.bind(collection);
    collection.insertOne = async (doc: Record<string, any>) => {
      if (doc.mission_id === 'm_bad') throw new Error('event rail insert failed');
      return insertOne(doc);
    };

    const record = await sweepActiveMissions(db, { now: NOW });
    expect(record.events_emitted).toBe(1);
    expect(record.errors).toEqual([{ mission_id: 'm_bad', error: 'event rail insert failed' }]);
    expect(events().map(e => e.mission_id)).toEqual(['m_good']);
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0].events_emitted).toBe(1);
    expect(sweeps()[0].errors).toEqual([{ mission_id: 'm_bad', error: 'event rail insert failed' }]);
  });

  it('emitting events still writes no mission state, state delta or epistemic entry', async () => {
    seedMission('m_stalled');
    seedDelta('m_stalled', 30);
    const statesBefore = JSON.stringify(FAKE_DB.collection('mission_states').docs);
    const deltasBefore = JSON.stringify(FAKE_DB.collection('state_deltas').docs);

    const record = await sweepActiveMissions(db, { now: NOW });
    expect(record.events_emitted).toBe(1);
    expect(JSON.stringify(FAKE_DB.collection('mission_states').docs)).toBe(statesBefore);
    expect(JSON.stringify(FAKE_DB.collection('state_deltas').docs)).toBe(deltasBefore);
    expect(FAKE_DB.collection('epistemic_entries').docs).toHaveLength(0);
  });
});
