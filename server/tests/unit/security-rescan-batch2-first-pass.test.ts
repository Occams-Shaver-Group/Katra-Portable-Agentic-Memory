/**
 * Security regression: runFirstPass must not trust a caller-supplied
 * first-pass record — forged/tampered plans are refused and ready requests
 * cannot execute as arbitrary identities (FINDING 10fc3980).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';

const holder = vi.hoisted(() => ({ db: null as any }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => holder.db,
  is_database_connected: () => holder.db !== null,
  connect_to_mongodb: async () => {},
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { MissionStateService } from '../../src/services/mission-cognition/mission-state-service.js';
import { planFirstPass, runFirstPass, FirstPassError } from '../../src/services/processing/independent-first-pass.js';
import { portfolioPolicyHash } from '../../src/services/processing/cognitive-allocation-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';
import type { MissionState } from '../../src/types/cognitive-control.js';

const owner: CallerIdentity = { user_id: 'agent-a', trusted: false };
const db = new FakeDb();

function makeMission(missionId: string, ownerId = owner.user_id): MissionState {
  return {
    schema_version: '1.0',
    mission_id: missionId,
    version: 1,
    title: 'First pass security mission',
    intent: 'security test',
    status: 'active',
    owner_id: ownerId,
    success_criteria: [{ id: 'c1', description: 'holds', status: 'unmet' }],
    objectives: [{ id: 'o1', description: 'o', status: 'in_progress', owner_id: ownerId, dependency_ids: [] }],
    authority_class: 'B',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

beforeEach(() => {
  db.reset();
  holder.db = db;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runFirstPass — caller-supplied pass is untrusted', () => {
  it('refuses a fabricated pass that is not on record', async () => {
    await new MissionStateService(db.asDb()).createMissionState(makeMission('m_forged'));
    const forged: any = {
      schema_version: '1.0',
      portfolio_id: 'cpass_forged',
      pass_id: 'cpass_forged',
      kind: 'first_pass',
      user_id: owner.user_id,
      mission_id: 'm_forged',
      team: [{ identity: 'agent-victim', mode: 'analyst', envelope_id: null }],
      requests: [{
        schema_version: '1.0',
        request_id: 'req-forged',
        pass_id: 'cpass_forged',
        status: 'ready',
        blocked_reason: null,
        agent: { identity: 'agent-victim', mode: 'analyst', mode_label: 'Analyst', envelope_id: null },
        mode_definition: { mode: 'analyst', operator_budget: 1 } as any,
        envelope: null,
        mission_digest: { mission_id: 'm_forged', trace_id: 't-victim', problem_state_digest: 'd', trace_summary: [], coverage_gaps: [], coverage_cells_total: 0, exclusions: [], mission_version: 1, title: '', intent: '' } as any,
        engine: { mode: 'explore', seed: 's', cycle_id: 'c', disposition: 'd' } as any,
      }],
      results: [],
      status: 'planned',
      counts: { agents: 1, ready: 1, blocked: 0, generated: 0, seeds: 0 },
      privacy: { private_content_included: false, shared: false },
      policy_hash: '',
      created_at: new Date().toISOString(),
    };
    forged.policy_hash = portfolioPolicyHash(forged);

    await expect(runFirstPass(db.asDb(), {
      userId: owner.user_id,
      missionId: 'm_forged',
      team: [{ identity: 'agent-victim', mode: 'analyst' }],
      caller: owner,
      pass: forged,
    })).rejects.toBeInstanceOf(FirstPassError);
    expect(db.collection('idea_seeds').docs).toHaveLength(0);
  });

  it('refuses a tampered stored plan whose requests target another identity', async () => {
    await new MissionStateService(db.asDb()).createMissionState(makeMission('m_tamper'));
    const planned = await planFirstPass(db.asDb(), {
      userId: owner.user_id,
      missionId: 'm_tamper',
      team: [{ identity: owner.user_id, mode: 'analyst' }],
      caller: owner,
    });
    expect(planned.pass.requests).toHaveLength(1);

    const tampered: any = structuredClone(planned.pass);
    tampered.requests[0].status = 'ready';
    tampered.requests[0].blocked_reason = null;
    tampered.requests[0].agent.identity = 'agent-victim';
    tampered.policy_hash = portfolioPolicyHash(tampered);

    await expect(runFirstPass(db.asDb(), {
      userId: owner.user_id,
      missionId: 'm_tamper',
      team: [{ identity: owner.user_id, mode: 'analyst' }],
      caller: owner,
      pass: tampered,
    })).rejects.toBeInstanceOf(FirstPassError);
    expect(db.collection('idea_seeds').docs).toHaveLength(0);
    expect(db.collection('imagination_runs').docs).toHaveLength(0);
  });

  it('refuses a stored pass pinned to a different mission than the request names', async () => {
    await new MissionStateService(db.asDb()).createMissionState(makeMission('m_one'));
    await new MissionStateService(db.asDb()).createMissionState(makeMission('m_two'));
    const planned = await planFirstPass(db.asDb(), {
      userId: owner.user_id,
      missionId: 'm_one',
      team: [{ identity: owner.user_id, mode: 'analyst' }],
      caller: owner,
    });

    await expect(runFirstPass(db.asDb(), {
      userId: owner.user_id,
      missionId: 'm_two',
      team: planned.pass.team as any,
      caller: owner,
      pass: planned.pass,
    })).rejects.toMatchObject({ code: 'forbidden' });
  });
});
