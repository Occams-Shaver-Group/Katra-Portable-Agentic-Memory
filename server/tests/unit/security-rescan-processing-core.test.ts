/**
 * Security rescan regressions — processing / core batch:
 *  - semantic-indexer never logs query text or caller PII
 *  - semantic-memory-service tenant-scoped node ids are injective and
 *    node/edge upserts include user_id in their filters
 *  - cognition dashboard mission skills only returns feedback for the
 *    mission's own skill names
 *  - affect engine persists and snapshots context-scoped state under the
 *    scoped key (and rate-limit response uses the scoped state)
 *  - operational distillation candidate reads/promotions ignore a
 *    client-supplied user_id for untrusted callers (and allow it for trusted)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';

const h = vi.hoisted(() => ({
  db: null as any,
  triplets: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.db !== null,
  connect_to_mongodb: async () => h.db,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    extractJson: async () => ({ triplets: h.triplets }),
    generateResponse: async () => '',
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { semanticIndexer } from '../../src/services/infrastructure/semantic-indexer.js';
import { SemanticMemoryService } from '../../src/services/memory/semantic-memory-service.js';
import { getMissionSkills } from '../../src/services/orchestration/cognition-dashboard-service.js';
import { AffectEngine } from '../../src/services/processing/affect-engine.js';
import { OperationalDistillationService } from '../../src/services/processing/operational-distillation-service.js';
import type { CallerIdentity } from '../../src/kernel/auth/caller-identity.js';

let db: FakeDb;

beforeEach(() => {
  db = new FakeDb();
  h.db = db;
  h.triplets = [];
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
});

afterEach(() => {
  delete process.env.COGNITIVE_CONTROL_ENABLED;
  delete process.env.KATRA_AFFECT_ENABLED;
  delete process.env.KATRA_AFFECT_IDENTITIES;
  vi.restoreAllMocks();
});

describe('semantic-indexer logging', () => {
  it('does not write the query text or caller id to logs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const query = 'PRIVATE JOURNAL SECRET QUERY';
    const result = await semanticIndexer.performSemanticSearch({
      userId: 'agent-secret-id',
      query,
      contentTypes: [],
    });
    expect(result.matches).toEqual([]);
    const logged = logSpy.mock.calls.map(args => args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ')).join('\n');
    expect(logged).not.toContain(query);
    expect(logged).not.toContain('agent-secret-id');
    expect(logged).toContain('queryLength');
  });
});

describe('semantic-memory-service tenant-scoped node ids', () => {
  it('distinguishes user "katra" + label "1 foo" from user "katra_1" + label "foo"', async () => {
    const sms = new SemanticMemoryService(db.asDb() as any);
    h.triplets = [{
      source: '1 foo', sourceType: 'ENTITY', relationship: 'relates to',
      target: 'Alpha', targetType: 'ENTITY',
    }];
    await sms.compactEpisodicToGraph('katra', 'ev-a', 'text a');
    h.triplets = [{
      source: 'foo', sourceType: 'ENTITY', relationship: 'relates to',
      target: 'Beta', targetType: 'ENTITY',
    }];
    await sms.compactEpisodicToGraph('katra_1', 'ev-b', 'text b');

    const nodes = db.collection('knowledge_nodes').docs;
    const ids = nodes.map(n => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('node_katra_1_foo');
    expect(ids).toContain('node_katra__1_foo');
    expect(nodes.find(n => n.id === 'node_katra_1_foo').user_id).toBe('katra');
    expect(nodes.find(n => n.id === 'node_katra__1_foo').user_id).toBe('katra_1');

    const edges = db.collection('knowledge_relationships').docs;
    expect(edges).toHaveLength(2);
    expect(edges.find(e => e.user_id === 'katra').from_id).toBe('node_katra_1_foo');
    expect(edges.find(e => e.user_id === 'katra_1').from_id).toBe('node_katra__1_foo');
  });

  it('scopes node and edge lookups by user_id', async () => {
    db.collection('knowledge_nodes').docs.push({
      id: 'node_katra_1_foo', user_id: 'someone-else', name: 'Foreign',
    });
    const sms = new SemanticMemoryService(db.asDb() as any);
    h.triplets = [{
      source: '1 foo', sourceType: 'ENTITY', relationship: 'relates to',
      target: 'Alpha', targetType: 'ENTITY',
    }];
    await sms.compactEpisodicToGraph('katra', 'ev-a', 'text a');
    const foreign = db.collection('knowledge_nodes').docs.find(
      (n: any) => n.id === 'node_katra_1_foo' && n.user_id === 'someone-else');
    expect(foreign).toBeTruthy();
    expect(foreign.name).toBe('Foreign');
    expect(db.collection('knowledge_nodes').docs.some(
      (n: any) => n.id === 'node_katra_1_foo' && n.user_id === 'katra')).toBe(true);
  });
});

describe('cognition dashboard mission skills feedback scoping', () => {
  it('returns only skill_feedback rows for skills used by this mission', async () => {
    db.collection('mission_states').docs.push({
      mission_id: 'm_skill', title: 'Skill mission', intent: 'test',
      status: 'active', version: 1, authority_class: 'B',
      owner_id: 'agent-a', success_criteria: [], stop_conditions: [],
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    });
    db.collection('cognitive_batons').docs.push({
      baton_id: 'b1', mission_id: 'm_skill', issued_at: '2026-01-01T00:00:00Z',
      mode: 'challenge', recipient_id: 'agent-a',
      skill_versions: { 'mission-state-management': '1.2.0' },
    });
    db.collection('skill_feedback').docs.push(
      { skill_name: 'mission-state-management', outcome: 'own-outcome', created_at: '2026-01-02T00:00:00Z' },
      { skill_name: 'foreign-skill', outcome: 'FOREIGN-SECRET-OUTCOME', created_at: '2026-01-03T00:00:00Z' },
    );

    const owner: CallerIdentity = { user_id: 'agent-a', trusted: false };
    const res = await getMissionSkills('m_skill', owner, {});
    expect(res.status).toBe(200);
    const outcomes = (res.body.feedback_outcomes as any[]).map(f => f.outcome);
    expect(outcomes).toEqual(['own-outcome']);
    expect(JSON.stringify(res.body)).not.toContain('FOREIGN-SECRET-OUTCOME');
  });
});

describe('affect engine context-scoped persistence', () => {
  it('snapshots and persists observe() under the scoped state key', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.KATRA_AFFECT_IDENTITIES = 'rescan-agent-ctx';
    const engine = AffectEngine.get_instance();
    const snap = await engine.observe('rescan-agent-ctx', {
      valence: 0.2, arousal: 0.3, weight: 0.5, source: 'content',
    }, 'sentry-cwe');
    expect(snap).not.toBeNull();
    expect(snap!.identity).toBe('rescan-agent-ctx');
    expect(snap!.context).toBe('sentry-cwe');

    const key = 'rescan-agent-ctx#sentry-cwe';
    const docs = db.collection('affect_state').docs.filter(d => d.user_id === key);
    expect(docs).toHaveLength(1);
    expect(docs[0].context).toBe('sentry-cwe');
    expect(db.collection('affect_state').docs.some(
      d => d.user_id === 'rescan-agent-ctx')).toBe(false);
  });

  it('rate-limited self-report returns the context-scoped state', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.KATRA_AFFECT_IDENTITIES = 'rescan-agent-rate';
    const engine = AffectEngine.get_instance();
    const first = await engine.recordSelfReport('rescan-agent-rate', 0.1, 0.2, 'calm', 'ctx-a');
    expect(first.accepted).toBe(true);
    expect(first.state?.context).toBe('ctx-a');
    const second = await engine.recordSelfReport('rescan-agent-rate', 0.1, 0.2, 'calm', 'ctx-a');
    expect(second.accepted).toBe(false);
    expect(second.reason).toMatch(/rate-limited/);
    expect(second.state?.context).toBe('ctx-a');
    expect(second.state?.identity).toBe('rescan-agent-rate');
  });

  it('consolidate persists the context-scoped key', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.KATRA_AFFECT_IDENTITIES = 'rescan-agent-cons';
    const engine = AffectEngine.get_instance();
    await engine.observe('rescan-agent-cons', {
      valence: 0.2, arousal: 0.3, weight: 0.5, source: 'content',
    }, 'ctx-b');
    // reset persistence state so consolidate force-write is observable
    const res = await engine.consolidate('rescan-agent-cons', 'ctx-b');
    expect(res.damped).toBe(true);
    const key = 'rescan-agent-cons#ctx-b';
    const docs = db.collection('affect_state').docs.filter(d => d.user_id === key);
    expect(docs).toHaveLength(1);
    expect(docs[0].context).toBe('ctx-b');
  });
});

describe('operational distillation caller pinning', () => {
  const candidate = {
    name: 'search-store',
    title: 'Search → Store',
    category: 'operational',
    description: 'test',
    trigger_conditions: [],
    observed_sequence: ['search', 'store'],
    observation_count: 3,
    success_count: 3,
    failure_count: 0,
    source_session_ids: [],
    first_observed: new Date(),
    last_observed: new Date(),
    auto_promote: false,
  } as any;

  it('untrusted callers cannot read another identity candidates via user_id', () => {
    const svc = OperationalDistillationService.get_instance() as any;
    svc.candidatesFor('victim').set('search-store', { ...candidate });
    const attacker: CallerIdentity = { user_id: 'agent-attacker', trusted: false };
    const read = runWithCaller(attacker, () => svc.getCandidates('victim'));
    expect(read).toEqual([]);
    // own candidates are readable
    svc.candidatesFor('agent-attacker').set('own-cand', { ...candidate, name: 'own-cand' });
    const own = runWithCaller(attacker, () => svc.getCandidates());
    expect(own.map((c: any) => c.name)).toEqual(['own-cand']);
  });

  it('untrusted callers cannot promote another identity candidate', () => {
    const svc = OperationalDistillationService.get_instance() as any;
    svc.candidatesFor('victim-promote').set('search-store', { ...candidate });
    const attacker: CallerIdentity = { user_id: 'agent-attacker', trusted: false };
    const ok = runWithCaller(attacker, () => svc.promoteCandidate('search-store', 'victim-promote'));
    expect(ok).toBe(false);
    expect(svc.candidatesFor('victim-promote').get('search-store').auto_promote).toBe(false);
  });

  it('trusted callers may name another identity', () => {
    const svc = OperationalDistillationService.get_instance() as any;
    svc.candidatesFor('victim-trusted').set('search-store', { ...candidate });
    const operator: CallerIdentity = { user_id: 'operator', trusted: true };
    const read = runWithCaller(operator, () => svc.getCandidates('victim-trusted'));
    expect(read.map((c: any) => c.name)).toEqual(['search-store']);
    const ok = runWithCaller(operator, () => svc.promoteCandidate('search-store', 'victim-trusted'));
    expect(ok).toBe(true);
    expect(svc.candidatesFor('victim-trusted').get('search-store').auto_promote).toBe(true);
  });
});
