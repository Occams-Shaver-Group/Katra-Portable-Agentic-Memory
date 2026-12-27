/**
 * Security regression tests — mission-cognition batch:
 *  - query_epistemic_ledger scopes entry_id lookups to the guarded mission
 *  - submit_state_delta rejects unknown/prototype operation fields
 *  - scheduler listQueue requires mission_id or scopes by caller
 *  - criterion additions validate status/evidence
 *  - idempotency-key dedupe is scoped to mission_id
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.COGNITIVE_CONTROL_ENABLED = 'write';
process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { handleCognitiveTool } from '../../src/services/mission-cognition/mcp-tools.js';
import { StateDeltaService } from '../../src/services/mission-cognition/state-delta-service.js';
import { MissionStateService } from '../../src/services/mission-cognition/mission-state-service.js';
import { SchedulerService } from '../../src/services/mission-cognition/scheduler-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';
import type { MissionState, StateDeltaDraft } from '../../src/types/cognitive-control.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'operator', trusted: true };
const owner: CallerIdentity = { user_id: 'agent-a', trusted: false };
const other: CallerIdentity = { user_id: 'agent-b', trusted: false };

function txt(result: Array<{ type: string; text: string }>): string {
  return result.map(r => r.text).join('\n');
}

function mission(missionId: string, ownerId = 'agent-a'): MissionState {
  return {
    schema_version: '1.0',
    mission_id: missionId,
    version: 1,
    title: `Mission ${missionId}`,
    intent: 'security test',
    status: 'active',
    owner_id: ownerId,
    success_criteria: [{ id: 'c1', description: 'first', status: 'unmet' }],
    objectives: [{ id: 'o1', description: 'first objective', status: 'pending', owner_id: ownerId, dependency_ids: [] }],
    authority_class: 'B',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function criterionDelta(missionId: string, key: string, value: unknown): StateDeltaDraft {
  return {
    schema_version: '1.0',
    idempotency_key: key,
    mission_id: missionId,
    base_mission_version: 1,
    author_id: 'agent-a',
    delta_type: 'SUCCESS_CRITERION_UPDATED',
    operations: [{ op: 'add', path: '/success_criteria/c2', value }],
    rationale: 'add criterion',
    confidence: 0.8,
  };
}

afterEach(() => FAKE_DB.reset());

describe('mission-cognition security batch', () => {
  it('query_epistemic_ledger refuses an entry_id belonging to another mission', async () => {
    const missions = new MissionStateService(FAKE_DB.asDb());
    const deltas = new StateDeltaService(FAKE_DB.asDb());
    await missions.createMissionState(mission('m_own', 'agent-a'));
    await missions.createMissionState(mission('m_secret', 'agent-victim'));
    const submitted = await deltas.submitDelta(
      {
        schema_version: '1.0',
        idempotency_key: 'secret-claim-0001',
        mission_id: 'm_secret',
        base_mission_version: 1,
        author_id: 'agent-victim',
        delta_type: 'CLAIM_ADDED',
        operations: [{ op: 'add', path: '/ledger_refs/-', value: 'secret' }],
        ledger_entries: [{
          schema_version: '1.0',
          mission_id: 'm_secret',
          entry_type: 'claim',
          statement: 'TOP-SECRET-MISSION-CLAIM',
          status: 'accepted',
          author_id: 'agent-victim',
          confidence: 0.9,
        }] as never,
        rationale: 'fixture',
        confidence: 0.9,
      } as StateDeltaDraft,
      { actorId: 'agent-victim' },
    );
    const entryId = submitted.ledger_entries?.[0]?.entry_id;
    expect(entryId).toBeTruthy();

    const out = txt(await handleCognitiveTool(
      'query_epistemic_ledger',
      { mission_id: 'm_own', entry_id: entryId },
      owner,
    ));
    expect(out).toContain('Ledger entry not found');
    expect(out).not.toContain('TOP-SECRET-MISSION-CLAIM');
  });

  it('submit_state_delta rejects unknown operation fields and prototype keys', async () => {
    const created = await handleCognitiveTool('create_mission_v2', {
      title: 'Operation shape mission',
      success_criteria: ['x'],
    }, owner);
    const missionId = (txt(created).match(/`(ms_[^`]+)`/) ?? [])[1];

    await expect(handleCognitiveTool('submit_state_delta', {
      mission_id: missionId,
      base_mission_version: 1,
      delta_type: 'OBJECTIVE_CREATED',
      operations: [{ op: 'add', path: '/objectives/o2', value: { id: 'o2', description: 'x' }, status: 'met' }],
      rationale: 'extra field must be rejected',
    }, owner)).rejects.toThrow();

    await expect(handleCognitiveTool('submit_state_delta', {
      mission_id: missionId,
      base_mission_version: 1,
      delta_type: 'OBJECTIVE_CREATED',
      operations: [{ op: 'add', path: '/objectives/o2', value: JSON.parse('{"__proto__":{"polluted":true},"id":"o2","description":"x"}') }],
      rationale: 'prototype key must be rejected',
    }, owner)).rejects.toThrow();
  });

  it('listQueue without mission_id is scoped to the caller (never every mission)', async () => {
    FAKE_DB.collection('mission_states').docs.push(
      { mission_id: 'm_a', owner_id: 'agent-a' },
      { mission_id: 'm_b', owner_id: 'agent-b' },
    );
    FAKE_DB.collection('cognitive_work_items').docs.push(
      { work_item_id: 'w_a', mission_id: 'm_a', status: 'queued', trigger: 'manual', mode: 'execute', description: 'a', features: { cognitive_cost: 1, cost_basis: 'proxy' }, updated_at: '2026-01-01T00:00:00Z' },
      { work_item_id: 'w_b', mission_id: 'm_b', status: 'queued', trigger: 'manual', mode: 'execute', description: 'b', features: { cognitive_cost: 1, cost_basis: 'proxy' }, updated_at: '2026-01-02T00:00:00Z' },
    );
    const scheduler = new SchedulerService(FAKE_DB.asDb());
    const own = await scheduler.listQueue(undefined, owner);
    expect(own.map(w => w.work_item_id)).toEqual(['w_a']);
    const all = await scheduler.listQueue(undefined, trusted);
    expect(all.map(w => w.work_item_id).sort()).toEqual(['w_a', 'w_b']);
    expect(await scheduler.listQueue(undefined)).toEqual([]);
  });

  it('SUCCESS_CRITERION_UPDATED addition validates status and requires evidence for met', async () => {
    const missions = new MissionStateService(FAKE_DB.asDb());
    const deltas = new StateDeltaService(FAKE_DB.asDb());
    await missions.createMissionState(mission('m_criteria'));

    await expect(deltas.submitDelta(
      criterionDelta('m_criteria', 'crit-bad-status-1', { description: 'bad', status: 'bogus' }),
      { actorId: 'agent-a' },
    )).rejects.toThrow(/not a criterion status/);

    await expect(deltas.submitDelta(
      criterionDelta('m_criteria', 'crit-met-no-ev-1', { description: 'met with no evidence', status: 'met' }),
      { actorId: 'agent-a' },
    )).rejects.toThrow(/requires at least one evidence_refs/);

    const accepted = await deltas.submitDelta(
      criterionDelta('m_criteria', 'crit-met-ev-0001', {
        description: 'met with evidence', status: 'met', evidence_refs: ['ref-1'],
      }),
      { actorId: 'agent-a' },
    );
    expect(accepted.status).toBe('accepted');
    const state = await missions.getMissionState('m_criteria');
    const c2 = state!.success_criteria.find(c => c.id === 'c2')!;
    expect(c2.status).toBe('met');
    expect(c2.evidence_refs).toEqual(['ref-1']);
  });

  it('idempotency keys are scoped per mission (same key in another mission is not disclosed)', async () => {
    const missions = new MissionStateService(FAKE_DB.asDb());
    const deltas = new StateDeltaService(FAKE_DB.asDb());
    await missions.createMissionState(mission('m_one'));
    await missions.createMissionState(mission('m_two'));
    const base = (missionId: string): StateDeltaDraft => ({
      schema_version: '1.0',
      idempotency_key: 'shared-idem-key-0001',
      mission_id: missionId,
      base_mission_version: 1,
      author_id: 'agent-a',
      delta_type: 'CLAIM_ADDED',
      operations: [{ op: 'add', path: '/ledger_refs/-', value: 'x' }],
      ledger_entries: [{
        schema_version: '1.0',
        mission_id: missionId,
        entry_type: 'claim',
        statement: `claim for ${missionId}`,
        status: 'accepted',
        author_id: 'agent-a',
        confidence: 0.7,
      }] as never,
      rationale: 'fixture',
      confidence: 0.7,
    });
    const first = await deltas.submitDelta(base('m_one'), { actorId: 'agent-a' });
    const second = await deltas.submitDelta(base('m_two'), { actorId: 'agent-a' });
    expect(first.mission_id).toBe('m_one');
    expect(second.mission_id).toBe('m_two');
    expect(second.delta_id).not.toBe(first.delta_id);
    expect(second.status).toBe('accepted');
  });
});
