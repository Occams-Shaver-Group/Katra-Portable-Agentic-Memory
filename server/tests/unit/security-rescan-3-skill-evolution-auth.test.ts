/**
 * Security rescan 3 — mission-cognition write authorization and skill
 * evolution gate hardening:
 *  - read visibility no longer authorizes writes on shared missions
 *  - skill/version identifiers are validated (slug + semver, no path separators)
 *  - canary outcome is runtime-validated and requires an active canary
 *  - separation of duties: proposer cannot complete/promote own canary; promoter
 *    differs from canary completer
 *  - stored telemetry can contradict a self-attested ok canary
 *  - replay evidence excludes missions/deltas/outcomes owned or attested by the
 *    candidate proposer
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.COGNITIVE_CONTROL_ENABLED = 'write';
process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  handleCognitiveTool,
  dispatchSchedulerTool,
  dispatchUncertaintyTool,
  dispatchActivationTool,
} from '../../src/services/mission-cognition/mcp-tools.js';
import {
  proposeSkillCandidate,
  runSkillReplay,
  startSkillCanary,
  completeSkillCanary,
  promoteSkillVersion,
  pinSkillVersion,
} from '../../src/services/mission-cognition/skill-evolution-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const FAKE_DB = new FakeDb();
const operator: CallerIdentity = { user_id: 'operator-human', trusted: true };
const owner: CallerIdentity = { user_id: 'owner-agent', trusted: false };
const stranger: CallerIdentity = { user_id: 'stranger-agent', trusted: false };

const txt = (r: Array<{ text: string }>) => r.map(x => x.text).join('\n');

beforeEach(() => {
  FAKE_DB.reset();
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
  process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
});

afterEach(() => {
  FAKE_DB.reset();
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
  process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
});

// ── finding #19: read guard vs write guard ────────────────────────────────

async function sharedMission(): Promise<string> {
  const created = await handleCognitiveTool(
    'create_mission_v2',
    { title: 'Shared mission', owner_id: 'owner-agent', shared_id: 'team-x', success_criteria: ['x'] },
    operator,
  );
  const missionId = (txt(created).match(/`(ms_[^`]+)`/) ?? [])[1];
  expect(missionId).toBeTruthy();
  return missionId;
}

function seedSchedulerDecision(decisionId: string, missionId: string): void {
  FAKE_DB.collection('scheduler_decisions').docs.push({
    decision_id: decisionId,
    mission_id: missionId,
    created_at: new Date().toISOString(),
    scheduler_mode: 'shadow',
  });
}

describe('shared mission write authorization (read != write)', () => {
  it('an untrusted non-owner can still READ a shared mission', async () => {
    const missionId = await sharedMission();
    const out = txt(await handleCognitiveTool('get_mission_state', { mission_id: missionId }, stranger));
    expect(out).not.toContain('Not authorized');
    expect(out).toContain('Shared mission');
  });

  it('an untrusted non-owner is refused every mutating mission tool on a shared mission', async () => {
    const missionId = await sharedMission();
    seedSchedulerDecision('dec-obs', missionId);

    const denied: string[] = [];

    denied.push(txt(await handleCognitiveTool('submit_state_delta', {
      mission_id: missionId, base_mission_version: 1, delta_type: 'CLAIM_ADDED',
      operations: [{ op: 'add', path: '/ledger_refs/-', value: 'x' }], rationale: 'stranger write',
    }, stranger)));

    denied.push(txt(await handleCognitiveTool('checkpoint_mission', { mission_id: missionId }, stranger)));

    denied.push(txt(await handleCognitiveTool('compile_cognitive_baton', {
      mission_id: missionId, recipient_id: 'worker', mode: 'execute', objective: 'o', deliverable: 'd',
    }, stranger)));

    denied.push(txt(await dispatchSchedulerTool('create_cognitive_work_item', {
      mission_id: missionId, description: 'stranger work item',
    }, stranger)));

    denied.push(txt(await dispatchUncertaintyTool('invalidate_decision', {
      mission_id: missionId, decision_entry_id: 'dec-1', reason: 'stranger',
    }, stranger)));

    denied.push(txt(await dispatchUncertaintyTool('propose_experiment', {
      mission_id: missionId, statement: 'experiment', separates_hypotheses: ['h1'],
    }, stranger)));

    denied.push(txt(await dispatchUncertaintyTool('record_experiment_result', {
      mission_id: missionId, experiment_entry_id: 'exp-1', summary: 'result',
    }, stranger)));

    denied.push(txt(await dispatchUncertaintyTool('create_blind_work_item', {
      mission_id: missionId, uncertainty_entry_id: 'u-1',
    }, stranger)));

    denied.push(txt(await dispatchUncertaintyTool('record_trigger_outcome', {
      mission_id: missionId, trigger: 'critic_disagreement', outcome: 'useful_information',
    }, stranger)));

    denied.push(txt(await dispatchActivationTool('record_allocator_observation', {
      decision_id: 'dec-obs', agent_id: 'agent-x', note: 'stranger observation',
    }, stranger)));

    for (const out of denied) {
      expect(out).toContain('Not authorized');
    }
    expect(FAKE_DB.collection('state_deltas').docs.length).toBe(0);
    expect(FAKE_DB.collection('cognitive_work_items').docs.length).toBe(0);
    expect(FAKE_DB.collection('trigger_evaluations').docs.length).toBe(0);
  });

  it('the owner and a trusted caller may mutate a shared mission', async () => {
    const missionId = await sharedMission();
    const now = new Date().toISOString();
    FAKE_DB.collection('epistemic_entries').docs.push(
      {
        entry_id: 'dec-1', mission_id: missionId, entry_type: 'decision', status: 'accepted',
        statement: 'the decision', author_id: 'owner-agent', confidence: 0.9, created_at: now, updated_at: now,
      },
      {
        entry_id: 'exp-1', mission_id: missionId, entry_type: 'experiment', status: 'active',
        statement: 'the experiment', author_id: 'owner-agent', confidence: 0.5, created_at: now, updated_at: now,
      },
      {
        entry_id: 'u-1', mission_id: missionId, entry_type: 'uncertainty', status: 'active',
        statement: 'open uncertainty', author_id: 'owner-agent', confidence: 0.5, created_at: now, updated_at: now,
      },
    );
    seedSchedulerDecision('dec-obs-owner', missionId);

    expect(txt(await handleCognitiveTool('submit_state_delta', {
      mission_id: missionId, base_mission_version: 1, delta_type: 'CLAIM_ADDED',
      operations: [{ op: 'add', path: '/ledger_refs/-', value: 'claim-1' }],
      rationale: 'owner write',
      ledger_entries: [{ entry_type: 'claim', statement: 'owner claim', confidence: 0.8 }],
    }, owner))).toContain('accepted');

    expect(txt(await handleCognitiveTool('checkpoint_mission', { mission_id: missionId }, owner)))
      .toContain('Checkpoint created');

    expect(txt(await handleCognitiveTool('compile_cognitive_baton', {
      mission_id: missionId, recipient_id: 'worker', mode: 'execute', objective: 'o', deliverable: 'd',
    }, owner))).toContain('Baton issued');

    expect(txt(await dispatchSchedulerTool('create_cognitive_work_item', {
      mission_id: missionId, description: 'owner work item',
    }, owner))).toContain('Work item queued');

    expect(txt(await dispatchUncertaintyTool('propose_experiment', {
      mission_id: missionId, statement: 'owner experiment', separates_hypotheses: ['dec-1'],
    }, owner))).toContain('Experiment proposed');

    expect(txt(await dispatchUncertaintyTool('record_experiment_result', {
      mission_id: missionId, experiment_entry_id: 'exp-1', summary: 'owner result',
    }, owner))).toContain('Result recorded');

    expect(txt(await dispatchUncertaintyTool('create_blind_work_item', {
      mission_id: missionId, uncertainty_entry_id: 'u-1',
    }, owner))).toContain('Blind work item');

    expect(txt(await dispatchUncertaintyTool('record_trigger_outcome', {
      mission_id: missionId, trigger: 'critic_disagreement', outcome: 'useful_information',
    }, owner))).toContain('Outcome recorded');
    const evalRow = FAKE_DB.collection('trigger_evaluations').docs.at(-1);
    expect(evalRow?.recorded_by).toBe('owner-agent');

    expect(txt(await dispatchUncertaintyTool('invalidate_decision', {
      mission_id: missionId, decision_entry_id: 'dec-1', reason: 'owner invalidation',
    }, owner))).toContain('invalidated');

    expect(txt(await dispatchActivationTool('record_allocator_observation', {
      decision_id: 'dec-obs-owner', agent_id: 'agent-x', note: 'owner observation',
    }, owner))).toContain('Observation recorded');

    // A trusted caller is allowed even when not the owner.
    expect(txt(await handleCognitiveTool('checkpoint_mission', { mission_id: missionId }, operator)))
      .toContain('Checkpoint created');
  });
});

// ── finding #8: skill evolution gates ─────────────────────────────────────

const PROPOSER = 'proposer-agent';
const STARTER = 'canary-starter';
const COMPLETER = 'canary-completer';
const PROMOTER = 'release-approver';

function seedHistory(
  skill: string,
  opts: { missions?: number; ownerId?: string; authorId?: string; idPrefix?: string } = {},
): string[] {
  const missions = opts.missions ?? 3;
  const ownerId = opts.ownerId ?? 'history-owner';
  const authorId = opts.authorId ?? 'history-author';
  const ids: string[] = [];
  for (let i = 0; i < missions; i++) {
    const id = `${opts.idPrefix ?? 'hist'}_${i}`;
    ids.push(id);
    FAKE_DB.collection('mission_states').docs.push({
      mission_id: id, title: id, intent: '', status: 'active', version: 1,
      authority_class: 'B', owner_id: ownerId, success_criteria: [], objectives: [],
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    FAKE_DB.collection('state_deltas').docs.push({
      delta_id: `d_${id}`, idempotency_key: `idem_${id}`, mission_id: id, base_mission_version: 1,
      author_id: authorId, delta_type: 'CLAIM_ADDED', operations: [], rationale: 'history',
      confidence: 0.5, status: 'accepted', skills_used: { [skill]: '1.0.0' },
      created_at: new Date().toISOString(),
    });
  }
  return ids;
}

function seedCanaryMission(missionId = 'canary-mission'): void {
  FAKE_DB.collection('mission_states').docs.push({
    mission_id: missionId, title: missionId, intent: '', status: 'active', version: 1,
    authority_class: 'B', owner_id: 'history-owner', success_criteria: [], objectives: [],
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  });
}

async function candidateWithPassingReplay(skill: string, version = '1.2.0') {
  seedHistory(skill);
  const cand = await proposeSkillCandidate(FAKE_DB, {
    skill, version, note: 'candidate', actorId: PROPOSER,
  });
  const replay = await runSkillReplay(FAKE_DB, { candidateId: cand.candidate_id!, actorId: 'operator' });
  expect(replay.verdict).toBe('pass');
  return cand;
}

describe('skill evolution identifier validation', () => {
  it('rejects path separators and non-slug skill identifiers and non-semver versions', async () => {
    for (const bad of ['../evil', 'a/b', 'a\\b', 'Upper', '']) {
      await expect(proposeSkillCandidate(FAKE_DB, {
        skill: bad, version: '1.0.0', note: 'bad',
        actorId: PROPOSER,
      })).rejects.toThrow(/skill and version are required|invalid skill\/version/);
    }
    for (const bad of ['1.0', '1.0.0/../../x', 'v1.0.0', '', '1.0.0\\evil']) {
      await expect(proposeSkillCandidate(FAKE_DB, {
        skill: 'good-skill', version: bad, note: 'bad', actorId: PROPOSER,
      })).rejects.toThrow(/skill and version are required|invalid skill\/version/);
    }
    expect(FAKE_DB.collection('skill_evolution').docs.length).toBe(0);

    seedCanaryMission();
    await expect(pinSkillVersion(FAKE_DB, {
      missionId: 'canary-mission', skill: 'good/skill', version: '1.0.0', actorId: 'operator',
    })).rejects.toThrow(/invalid skill\/version/);
    await expect(pinSkillVersion(FAKE_DB, {
      missionId: 'canary-mission', skill: 'good-skill', version: '1.0.0/evil', actorId: 'operator',
    })).rejects.toThrow(/invalid skill\/version/);
    expect(FAKE_DB.collection('skill_evolution').docs.length).toBe(0);
  });
});

describe('skill evolution canary and promotion guarantees', () => {
  it('runtime-validates canary outcome even when the TypeScript enum is bypassed', async () => {
    seedCanaryMission();
    const cand = await candidateWithPassingReplay('slug-skill');
    await startSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, missionId: 'canary-mission', actorId: STARTER });
    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'approved' as never, actorId: COMPLETER,
    })).rejects.toThrow(/invalid canary outcome/);
  });

  it('requires an active canary, refuses a second completion, and rejects self-completion', async () => {
    seedCanaryMission();
    const cand = await candidateWithPassingReplay('slug-skill');

    // Never started -> refused.
    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: COMPLETER,
    })).rejects.toThrow(/no active canary/);

    await startSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, missionId: 'canary-mission', actorId: STARTER });

    // Proposer cannot complete their own canary.
    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: PROPOSER,
    })).rejects.toThrow(/separation of duties/);

    // Starter cannot be the completer either.
    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: STARTER,
    })).rejects.toThrow(/separation of duties/);

    await completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: COMPLETER,
    });
    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: COMPLETER,
    })).rejects.toThrow(/already completed/);
  });

  it('requires distinct proposer, canary completer, and promoter before touching the registry', async () => {
    seedCanaryMission();
    const cand = await candidateWithPassingReplay('slug-skill');
    await startSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, missionId: 'canary-mission', actorId: STARTER });
    await completeSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, outcome: 'ok', actorId: COMPLETER });

    await expect(promoteSkillVersion(FAKE_DB, { candidateId: cand.candidate_id!, actorId: PROPOSER }))
      .rejects.toThrow(/separation of duties/);
    await expect(promoteSkillVersion(FAKE_DB, { candidateId: cand.candidate_id!, actorId: COMPLETER }))
      .rejects.toThrow(/separation of duties/);
    expect(FAKE_DB.collection('skill_registry').docs.length).toBe(0);

    const promoted = await promoteSkillVersion(FAKE_DB, { candidateId: cand.candidate_id!, actorId: PROMOTER });
    expect(promoted.kind).toBe('promotion');
    expect(FAKE_DB.collection('skill_registry').docs[0]).toEqual(
      expect.objectContaining({ skill: 'slug-skill', current_version: '1.2.0' }),
    );
  });

  it('refuses an ok canary contradicted by recorded unnecessary_cost evidence in the window', async () => {
    seedCanaryMission();
    const cand = await candidateWithPassingReplay('slug-skill');
    await startSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, missionId: 'canary-mission', actorId: STARTER });
    const started = FAKE_DB.collection('skill_evolution').docs.find(
      (r: any) => r.kind === 'canary' && r.detail?.status === 'active',
    );
    FAKE_DB.collection('trigger_evaluations').docs.push({
      evaluation_id: 'eval-regressed',
      mission_id: 'canary-mission',
      trigger: 'critic_disagreement',
      fired_at: new Date(Date.parse(started.created_at) + 1).toISOString(),
      outcome: 'unnecessary_cost',
      token_cost: 10,
    });

    await expect(completeSkillCanary(FAKE_DB, {
      candidateId: cand.candidate_id!, outcome: 'ok', actorId: COMPLETER,
    })).rejects.toThrow(/regression evidence/);
    const completed = FAKE_DB.collection('skill_evolution').docs.find(
      (r: any) => r.kind === 'canary' && r.detail?.status === 'completed',
    );
    expect(completed).toBeUndefined();
  });

  it('promotion re-checks stored telemetry and refuses a forged completed ok-canary', async () => {
    seedCanaryMission();
    const cand = await candidateWithPassingReplay('slug-skill');
    await startSkillCanary(FAKE_DB, { candidateId: cand.candidate_id!, missionId: 'canary-mission', actorId: STARTER });
    const started = FAKE_DB.collection('skill_evolution').docs.find(
      (r: any) => r.kind === 'canary' && r.detail?.status === 'active',
    );
    const evalAt = new Date(Date.parse(started.created_at) + 1).toISOString();
    const completedAt = new Date(Date.parse(started.created_at) + 2).toISOString();
    FAKE_DB.collection('skill_evolution').docs.push({
      entry_id: 'forged-completed-canary',
      kind: 'canary',
      skill: 'slug-skill',
      version: '1.2.0',
      actor_id: COMPLETER,
      candidate_id: cand.candidate_id,
      mission_id: 'canary-mission',
      created_at: completedAt,
      detail: { status: 'completed', outcome: 'ok' },
    });
    FAKE_DB.collection('trigger_evaluations').docs.push({
      evaluation_id: 'eval-regressed-promotion',
      mission_id: 'canary-mission',
      trigger: 'critic_disagreement',
      fired_at: evalAt,
      outcome: 'unnecessary_cost',
      token_cost: 10,
    });

    await expect(promoteSkillVersion(FAKE_DB, { candidateId: cand.candidate_id!, actorId: PROMOTER }))
      .rejects.toThrow(/regression evidence/);
    expect(FAKE_DB.collection('skill_registry').docs.length).toBe(0);
  });
});

describe('skill replay evidence cannot be self-attested by the proposer', () => {
  it('excludes usage from missions owned by the candidate proposer', async () => {
    seedHistory('slug-skill', { ownerId: PROPOSER, authorId: 'history-author', idPrefix: 'own' });
    const cand = await proposeSkillCandidate(FAKE_DB, {
      skill: 'slug-skill', version: '1.0.0', note: 'self-owned history', actorId: PROPOSER,
    });
    const replay = await runSkillReplay(FAKE_DB, { candidateId: cand.candidate_id!, actorId: 'operator' });
    expect(replay.verdict).toBe('insufficient');
    expect(replay.detail.historical_usage_missions).toBe(0);
  });

  it('excludes usage from deltas authored by the candidate proposer', async () => {
    seedHistory('slug-skill', { ownerId: 'history-owner', authorId: PROPOSER, idPrefix: 'authored' });
    const cand = await proposeSkillCandidate(FAKE_DB, {
      skill: 'slug-skill', version: '1.0.0', note: 'self-authored history', actorId: PROPOSER,
    });
    const replay = await runSkillReplay(FAKE_DB, { candidateId: cand.candidate_id!, actorId: 'operator' });
    expect(replay.verdict).toBe('insufficient');
    expect(replay.detail.historical_usage_missions).toBe(0);
  });

  it('excludes trigger outcomes attested by the candidate proposer from the negative rate', async () => {
    const ids = seedHistory('slug-skill', { ownerId: 'history-owner', authorId: 'history-author' });
    for (const id of ids) {
      FAKE_DB.collection('trigger_evaluations').docs.push({
        evaluation_id: `eval_${id}`,
        mission_id: id,
        trigger: 'critic_disagreement',
        fired_at: new Date().toISOString(),
        outcome: 'unnecessary_cost',
        token_cost: 10,
        recorded_by: PROPOSER,
      });
    }
    const cand = await proposeSkillCandidate(FAKE_DB, {
      skill: 'slug-skill', version: '1.0.0', note: 'poisoned outcomes', actorId: PROPOSER,
    });
    const replay = await runSkillReplay(FAKE_DB, { candidateId: cand.candidate_id!, actorId: 'operator' });
    expect(replay.verdict).toBe('pass');
    expect(replay.detail.total_outcomes).toBe(0);
    expect(replay.detail.negative_outcomes).toBe(0);
  });

  it('still passes on independent historical missions and outcomes', async () => {
    const ids = seedHistory('slug-skill', { ownerId: 'history-owner', authorId: 'history-author' });
    for (const id of ids) {
      FAKE_DB.collection('trigger_evaluations').docs.push({
        evaluation_id: `eval_ok_${id}`,
        mission_id: id,
        trigger: 'critic_disagreement',
        fired_at: new Date().toISOString(),
        outcome: 'useful_information',
        token_cost: 10,
        recorded_by: 'history-author',
      });
    }
    const cand = await proposeSkillCandidate(FAKE_DB, {
      skill: 'slug-skill', version: '1.0.0', note: 'independent evidence', actorId: PROPOSER,
    });
    const replay = await runSkillReplay(FAKE_DB, { candidateId: cand.candidate_id!, actorId: 'operator' });
    expect(replay.verdict).toBe('pass');
    expect(replay.detail.historical_usage_missions).toBe(3);
    expect(replay.detail.total_outcomes).toBe(3);
    expect(replay.detail.negative_outcomes).toBe(0);
  });
});
