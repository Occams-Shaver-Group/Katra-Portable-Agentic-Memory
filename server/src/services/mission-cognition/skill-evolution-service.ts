// Phase 8: skill evolution — candidate → replay → canary → promotion, with NO
// path around the gates (contract §4.11-4.16, decisive test B).
//
//   §4.12  promotion without replay evidence, or without canary evidence, is
//          REFUSED and the refusal is recorded
//   §4.13  replay reads historical missions from stored records; a candidate
//          that regresses (recorded negative outcomes) is rejected on that
//          evidence
//   §4.14  canary is scoped (one mission) and reversible (recorded outcome,
//          revocation recorded)
//   §4.15  an active mission's skill version is pinned unless an explicit
//          migration is approved (pin records; trusted callers only)
//   §4.16  promotion requires the configured evidence threshold — a single
//          good run (1 historical usage) is insufficient by construction
//
// All records live in skill_evolution (one collection, declared in
// collections.ts); the promoted version registry lives in skill_registry.
// The promotion path lives entirely in mission-cognition (contract §3 rule:
// prefer not to touch skill-loader-service.ts — this service does not).
// Part of the no-publish branch feat/cognitive-control-local.
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { COLLECTIONS } from './collections.js';
import type { SkillCandidateState, SkillEvolutionRecord } from '../../types/cognitive-control.js';

/** §4.16: replay must cover at least this many historical missions. */
export const REPLAY_MIN_USAGE = 3;
/** §4.13: recorded negative outcomes above this share of usage = regression. */
export const REPLAY_MAX_NEGATIVE_RATE = 0.5;

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;

function validateSkillVersion(skill: string, version: string): { skill: string; version: string } {
  const s = skill.trim();
  const v = version.trim();
  if (!s || !v) throw new Error('skill and version are required');
  if (!SKILL_SLUG_RE.test(s) || !SEMVER_RE.test(v)) {
    throw new Error('invalid skill/version: skill must be a slug and version must be semver (path separators rejected)');
  }
  return { skill: s, version: v };
}

async function canaryRegressionEvidence(
  db: Db,
  missionId: string,
  since: string,
  until?: string,
): Promise<{ regressions: number; total: number }> {
  const rows = (await db
    .collection(COLLECTIONS.triggerEvaluations)
    .find({ mission_id: missionId }, { projection: { _id: 0, outcome: 1, fired_at: 1 } })
    .toArray()) as any[];
  const inWindow = rows.filter(r => {
    if (typeof r.fired_at !== 'string') return false;
    if (r.fired_at < since) return false;
    if (until && r.fired_at > until) return false;
    return true;
  });
  return {
    total: inWindow.length,
    regressions: inWindow.filter(r => r.outcome === 'unnecessary_cost').length,
  };
}

async function record(
  db: Db,
  entry: Omit<SkillEvolutionRecord, 'entry_id' | 'created_at'>,
): Promise<SkillEvolutionRecord> {
  const full: SkillEvolutionRecord = {
    entry_id: randomUUID(),
    created_at: new Date().toISOString(),
    ...entry,
  };
  await db.collection(COLLECTIONS.skillEvolution).insertOne(full);
  return full;
}

async function refuse(db: Db, skill: string, actorId: string, reason: string, candidateId?: string): Promise<void> {
  await record(db, {
    kind: 'refusal',
    skill,
    actor_id: actorId,
    candidate_id: candidateId,
    note: reason,
  });
}

// ── candidate ──────────────────────────────────────────────────────────────

export async function proposeSkillCandidate(
  db: Db,
  opts: { skill: string; version: string; note: string; actorId: string },
): Promise<SkillEvolutionRecord> {
  const { skill, version } = validateSkillVersion(opts.skill, opts.version);
  return record(db, {
    kind: 'candidate',
    skill,
    version,
    actor_id: opts.actorId,
    candidate_id: `cand_${randomUUID().slice(0, 8)}`,
    note: opts.note,
  });
}

// ── replay (read-only over stored history) ────────────────────────────────

export async function runSkillReplay(
  db: Db,
  opts: { candidateId: string; actorId: string },
): Promise<{ verdict: 'pass' | 'fail' | 'insufficient'; detail: Record<string, unknown> }> {
  const candidate = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'candidate' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!candidate) throw new Error(`candidate not found: ${opts.candidateId}`);

  const existing = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'replay' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (existing) {
    return { verdict: (existing.detail?.verdict as any) ?? 'insufficient', detail: existing.detail ?? {} };
  }

  // Historical usage: every stored delta or baton that recorded this skill,
  // EXCLUDING evidence the candidate proposer authored or owns. A candidate
  // cannot self-attest its own replay evidence by writing missions/deltas.
  const deltas = (await db
    .collection(COLLECTIONS.stateDeltas)
    .find({}, { projection: { _id: 0, mission_id: 1, skills_used: 1, author_id: 1 } })
    .toArray()) as any[];
  const batons = (await db
    .collection(COLLECTIONS.cognitiveBatons)
    .find({}, { projection: { _id: 0, mission_id: 1, skill_versions: 1, recipient_id: 1 } })
    .toArray()) as any[];

  const candidateMissionIds = new Set<string>();
  for (const d of deltas) {
    if (d.skills_used && Object.prototype.hasOwnProperty.call(d.skills_used, candidate.skill)) candidateMissionIds.add(d.mission_id);
  }
  for (const b of batons) {
    if (b.skill_versions && Object.prototype.hasOwnProperty.call(b.skill_versions, candidate.skill)) candidateMissionIds.add(b.mission_id);
  }
  const missionRows = candidateMissionIds.size > 0
    ? (await db
        .collection(COLLECTIONS.missionStates)
        .find({ mission_id: { $in: [...candidateMissionIds] } }, { projection: { _id: 0, mission_id: 1, owner_id: 1 } })
        .toArray()) as any[]
    : [];
  const ownerByMission = new Map<string, string | undefined>();
  for (const m of missionRows) ownerByMission.set(m.mission_id, m.owner_id);
  const isIndependentMission = (missionId: unknown): boolean => {
    if (typeof missionId !== 'string') return false;
    const owner = ownerByMission.get(missionId);
    return owner !== undefined && owner !== candidate.actor_id;
  };

  const usageMissions = new Set<string>();
  for (const d of deltas) {
    if (!d.skills_used || !Object.prototype.hasOwnProperty.call(d.skills_used, candidate.skill)) continue;
    if (d.author_id === candidate.actor_id) continue;
    if (!isIndependentMission(d.mission_id)) continue;
    usageMissions.add(d.mission_id);
  }
  for (const b of batons) {
    if (!b.skill_versions || !Object.prototype.hasOwnProperty.call(b.skill_versions, candidate.skill)) continue;
    if (b.recipient_id === candidate.actor_id) continue;
    if (!isIndependentMission(b.mission_id)) continue;
    usageMissions.add(b.mission_id);
  }

  // Recorded negative outcomes on the missions that used the skill. Outcomes
  // attributed to the candidate proposer are excluded from the evidence.
  const evaluationRows = usageMissions.size > 0
    ? (await db
        .collection(COLLECTIONS.triggerEvaluations)
        .find(
          { mission_id: { $in: [...usageMissions] } },
          { projection: { _id: 0, mission_id: 1, outcome: 1, actor_id: 1, recorded_by: 1 } },
        )
        .toArray()) as any[]
    : [];
  const independentOutcomes = evaluationRows.filter(
    e => e.actor_id !== candidate.actor_id && e.recorded_by !== candidate.actor_id,
  );
  const negative = independentOutcomes.filter(e => e.outcome === 'unnecessary_cost').length;
  const totalOutcomes = independentOutcomes.length;

  const usage = usageMissions.size;
  const negativeRate = totalOutcomes > 0 ? negative / totalOutcomes : 0;
  const verdict: 'pass' | 'fail' | 'insufficient' =
    usage < REPLAY_MIN_USAGE
      ? 'insufficient'
      : negativeRate > REPLAY_MAX_NEGATIVE_RATE
        ? 'fail'
        : 'pass';

  const detail = {
    verdict,
    historical_usage_missions: usage,
    replay_min_usage: REPLAY_MIN_USAGE,
    negative_outcomes: negative,
    total_outcomes: totalOutcomes,
    negative_rate: negativeRate,
    replay_max_negative_rate: REPLAY_MAX_NEGATIVE_RATE,
    basis: 'state_deltas.skills_used + cognitive_batons.skill_versions over historical missions not owned/authored by the candidate proposer; trigger_evaluations outcomes, read from stored records and excluding proposer-attested rows',
  };
  await record(db, {
    kind: 'replay',
    skill: candidate.skill,
    version: candidate.version,
    actor_id: opts.actorId,
    candidate_id: opts.candidateId,
    detail,
  });
  return { verdict, detail };
}

// ── canary (scoped, reversible) ───────────────────────────────────────────

export async function startSkillCanary(
  db: Db,
  opts: { candidateId: string; missionId: string; actorId: string },
): Promise<SkillEvolutionRecord> {
  const candidate = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'candidate' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!candidate) throw new Error(`candidate not found: ${opts.candidateId}`);
  const replay = await runSkillReplay(db, { candidateId: opts.candidateId, actorId: opts.actorId });
  if (replay.verdict !== 'pass') {
    await refuse(db, candidate.skill, opts.actorId, `canary refused: replay verdict ${replay.verdict}`, opts.candidateId);
    throw new Error(`canary refused: replay verdict ${replay.verdict} (refusal recorded)`);
  }
  const mission = await db.collection(COLLECTIONS.missionStates).findOne({ mission_id: opts.missionId }, { projection: { mission_id: 1 } });
  if (!mission) throw new Error(`mission not found: ${opts.missionId}`);
  return record(db, {
    kind: 'canary',
    skill: candidate.skill,
    version: candidate.version,
    actor_id: opts.actorId,
    candidate_id: opts.candidateId,
    mission_id: opts.missionId,
    detail: { status: 'active' },
  });
}

export async function completeSkillCanary(
  db: Db,
  opts: { candidateId: string; outcome: 'ok' | 'regressed'; actorId: string },
): Promise<SkillEvolutionRecord> {
  if (opts.outcome !== 'ok' && opts.outcome !== 'regressed') {
    throw new Error(`invalid canary outcome: ${JSON.stringify(opts.outcome)} (expected 'ok' or 'regressed')`);
  }
  const candidate = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'candidate' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!candidate) throw new Error(`candidate not found: ${opts.candidateId}`);

  if (opts.actorId === candidate.actor_id) {
    await refuse(db, candidate.skill, opts.actorId, 'canary refused: separation of duties — canary completer must differ from candidate proposer', opts.candidateId);
    throw new Error('canary refused: separation of duties — canary completer must differ from candidate proposer (refusal recorded)');
  }

  const completed = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'canary', 'detail.status': 'completed' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (completed) {
    await refuse(db, candidate.skill, opts.actorId, 'canary refused: canary already completed', opts.candidateId);
    throw new Error('canary refused: canary already completed (refusal recorded)');
  }

  const canary = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'canary', 'detail.status': 'active' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!canary) {
    await refuse(db, candidate.skill, opts.actorId, 'canary refused: no active canary (missing or already completed)', opts.candidateId);
    throw new Error(`canary refused: no active canary recorded for ${opts.candidateId} (refusal recorded)`);
  }
  if (opts.actorId === canary.actor_id) {
    await refuse(db, candidate.skill, opts.actorId, 'canary refused: separation of duties — canary completer must differ from canary starter', opts.candidateId);
    throw new Error('canary refused: separation of duties — canary completer must differ from canary starter (refusal recorded)');
  }

  const evidence = canary.mission_id
    ? await canaryRegressionEvidence(db, canary.mission_id, canary.created_at)
    : { regressions: 0, total: 0 };
  if (opts.outcome === 'ok' && evidence.regressions > 0) {
    await refuse(db, candidate.skill, opts.actorId, `canary refused: stored evidence shows ${evidence.regressions} unnecessary_cost outcome(s) during the canary window`, opts.candidateId);
    throw new Error('canary refused: outcome ok contradicts recorded regression evidence (refusal recorded)');
  }

  return record(db, {
    kind: 'canary',
    skill: canary.skill,
    version: canary.version,
    actor_id: opts.actorId,
    candidate_id: opts.candidateId,
    mission_id: canary.mission_id,
    detail: {
      status: 'completed',
      outcome: opts.outcome,
      server_observed: {
        regression_outcomes: evidence.regressions,
        total_outcomes: evidence.total,
        window_start: canary.created_at,
        checked_at: new Date().toISOString(),
      },
    },
  });
}

// ── promotion (the gated end of the chain) ────────────────────────────────

export async function promoteSkillVersion(
  db: Db,
  opts: { candidateId: string; actorId: string },
): Promise<SkillEvolutionRecord> {
  const candidate = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'candidate' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!candidate) throw new Error(`candidate not found: ${opts.candidateId}`);

  // §4.12 gate 1: replay evidence (a single good run is insufficient by
  // construction — replay requires REPLAY_MIN_USAGE historical missions).
  const replay = await runSkillReplay(db, { candidateId: opts.candidateId, actorId: opts.actorId });
  if (replay.verdict !== 'pass') {
    await refuse(db, candidate.skill, opts.actorId, `promotion refused: no replay evidence (verdict ${replay.verdict})`, opts.candidateId);
    throw new Error(`promotion refused: no replay evidence (verdict ${replay.verdict}, refusal recorded)`);
  }

  // §4.12 gate 2: canary evidence — started AND completed with outcome 'ok'.
  // (Filtered on the completed marker, not sort order: same-millisecond rows
  // would otherwise tie and the active row could be read.)
  const canary = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'canary', 'detail.status': 'completed' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!canary || canary.detail?.outcome !== 'ok') {
    await refuse(db, candidate.skill, opts.actorId, `promotion refused: no completed ok-canary evidence${canary ? ` (canary outcome ${JSON.stringify(canary.detail?.outcome)})` : ''}`, opts.candidateId);
    throw new Error('promotion refused: no completed ok-canary evidence (refusal recorded)');
  }

  // Gate 3: canary provenance + separation of duties. A candidate proposer
  // cannot complete their own canary or promote their own candidate, and the
  // promoter must differ from the canary completer. The started canary record
  // must exist and stored regression evidence must not contradict outcome ok.
  const started = await db.collection(COLLECTIONS.skillEvolution).findOne(
    { candidate_id: opts.candidateId, kind: 'canary', 'detail.status': 'active' },
    { projection: { _id: 0 } },
  ) as unknown as SkillEvolutionRecord | null;
  if (!started) {
    await refuse(db, candidate.skill, opts.actorId, 'promotion refused: no active canary start record', opts.candidateId);
    throw new Error('promotion refused: no active canary start record (refusal recorded)');
  }
  if (canary.actor_id === candidate.actor_id || started.actor_id === canary.actor_id) {
    await refuse(db, candidate.skill, opts.actorId, 'promotion refused: separation of duties — canary completer must differ from proposer and canary starter', opts.candidateId);
    throw new Error('promotion refused: separation of duties (canary completer, refusal recorded)');
  }
  if (opts.actorId === candidate.actor_id || opts.actorId === canary.actor_id) {
    await refuse(db, candidate.skill, opts.actorId, 'promotion refused: separation of duties — promoter must differ from candidate proposer and canary completer', opts.candidateId);
    throw new Error('promotion refused: separation of duties — promoter must differ from candidate proposer and canary completer (refusal recorded)');
  }
  if (canary.mission_id) {
    const evidence = await canaryRegressionEvidence(db, canary.mission_id, started.created_at, canary.created_at);
    if (evidence.regressions > 0) {
      await refuse(db, candidate.skill, opts.actorId, `promotion refused: stored evidence shows ${evidence.regressions} unnecessary_cost outcome(s) during the canary window`, opts.candidateId);
      throw new Error('promotion refused: ok-canary contradicted by recorded regression evidence (refusal recorded)');
    }
  }

  await db.collection(COLLECTIONS.skillRegistry).updateOne(
    { skill: candidate.skill },
    { $set: { skill: candidate.skill, current_version: candidate.version, promoted_by: opts.actorId, promoted_at: new Date().toISOString(), candidate_id: opts.candidateId } },
    { upsert: true } as any,
  );
  return record(db, {
    kind: 'promotion',
    skill: candidate.skill,
    version: candidate.version,
    actor_id: opts.actorId,
    candidate_id: opts.candidateId,
    detail: { replay: replay.detail, canary: canary.detail },
  });
}

// ── pin (explicit migration approval; trusted callers only at the tool layer) ─

export async function pinSkillVersion(
  db: Db,
  opts: { missionId: string; skill: string; version: string; actorId: string },
): Promise<SkillEvolutionRecord> {
  const { skill, version } = validateSkillVersion(opts.skill, opts.version);
  const mission = await db.collection(COLLECTIONS.missionStates).findOne({ mission_id: opts.missionId }, { projection: { mission_id: 1 } });
  if (!mission) throw new Error(`mission not found: ${opts.missionId}`);
  return record(db, {
    kind: 'pin',
    skill,
    version,
    actor_id: opts.actorId,
    mission_id: opts.missionId,
    note: 'explicit version migration for an active mission (§4.15)',
  });
}

// ── state ─────────────────────────────────────────────────────────────────

export async function candidateState(db: Db, candidateId: string): Promise<SkillCandidateState | null> {
  const rows = (await db
    .collection(COLLECTIONS.skillEvolution)
    .find({ candidate_id: candidateId }, { projection: { _id: 0 } })
    .sort({ created_at: 1 })
    .toArray()) as unknown as SkillEvolutionRecord[];
  const candidate = rows.find(r => r.kind === 'candidate');
  if (!candidate) return null;
  const replay = rows.find(r => r.kind === 'replay');
  const canaries = rows.filter(r => r.kind === 'canary');
  const lastCanary = canaries[canaries.length - 1];
  const promotion = rows.find(r => r.kind === 'promotion');
  return {
    candidate_id: candidateId,
    skill: candidate.skill,
    version: candidate.version!,
    note: candidate.note ?? '',
    proposed_by: candidate.actor_id,
    proposed_at: candidate.created_at,
    replay_verdict: (replay?.detail?.verdict as any) ?? null,
    replay_detail: replay?.detail,
    canary_started: canaries.length > 0,
    canary_outcome: lastCanary?.detail?.status === 'completed' ? (lastCanary.detail.outcome as any) : null,
    promoted: Boolean(promotion),
    promoted_at: promotion?.created_at,
  };
}

export async function activePinForMission(db: Db, missionId: string, skill: string): Promise<SkillEvolutionRecord | null> {
  return db.collection(COLLECTIONS.skillEvolution).findOne(
    { mission_id: missionId, skill, kind: 'pin' },
    { projection: { _id: 0 }, sort: { created_at: -1 } },
  ) as unknown as SkillEvolutionRecord | null;
}
