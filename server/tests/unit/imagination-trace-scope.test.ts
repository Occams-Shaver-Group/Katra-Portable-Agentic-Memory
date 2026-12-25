/**
 * F4.5 (K19, part 1) — one orchestrator, one engine; the trace is scoped to
 * the cycle.
 *
 * What is proved here, against the REAL services (only `llmService.extractJson`
 * is stubbed — no network, no provider):
 *
 *   A. module shape — `imagination-service.js` exports `runImaginationEngine`
 *      and no longer exports `runImaginationCycle`; the orchestrator
 *      `imagination-cycle-service.js` is the only `runImaginationCycle` entry;
 *   B. traceId — with two traces for one mission (older A, newer B), the
 *      engine reads the NAMED trace A (seeds cite A's derived signal ids,
 *      never B's), while a run without `traceId` still reads the newest (B);
 *   C. failures — an unknown `traceId` rejects with `no_salience_trace` naming
 *      the id and writes no seeds; another identity's trace is not found;
 *   D. cycle scoping — a full orchestrator cycle passes its OWN produced trace
 *      to the engine, even when a newer salience trace row exists in the
 *      store, so the admitted seeds cite signal ids derived from the cycle's
 *      trace, never the newer decoy's.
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
import { llmService } from '../../src/services/infrastructure/llm-service.js';
import {
  OPERATOR_USER,
  OTHER_USER,
  SCENARIO_MISSION,
  focusedOutput,
  imaginationOutput,
  newestTrace,
  offeredSignalIds,
  seedScenario,
} from '../helpers/imagination-scenario.js';
import {
  ImaginationError,
  runImaginationEngine,
} from '../../src/services/processing/imagination-service.js';
import * as imaginationServiceModule from '../../src/services/processing/imagination-service.js';
import {
  runImaginationCycle,
} from '../../src/services/processing/imagination-cycle-service.js';
import * as imaginationCycleModule from '../../src/services/processing/imagination-cycle-service.js';
import { sha256Hex, traceSignalId } from '../../src/services/processing/imagination-operators.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const OWNER: CallerIdentity = { user_id: OPERATOR_USER, trusted: false };
const TRACES = 'salience_traces';
const SEEDS = 'idea_seeds';
const RUNS = 'imagination_runs';

const KNOBS = ['FOCUSED_IMAGINATION', 'CREATIVE_BATON_PROMOTION'];

let db: FakeDb;
let respond: (system: string, prompt: string) => Promise<Record<string, unknown>>;
const spies: Array<{ mockRestore: () => void }> = [];

/**
 * Distinct content tokens derived from the offered signal id, appended to the
 * stub seed's claim so two runs over two different traces produce genuinely
 * different claims (the archive rejects restatements, and the claims must not
 * collapse into one cell merely because the stub is deterministic).
 */
function distinctTokens(signalId: string, count = 10): string {
  const hex = sha256Hex(`trace-scope-stub:${signalId}`);
  return Array.from({ length: count }, (_value, index) => `t${hex.slice(index * 2, index * 2 + 6)}`).join(' ');
}

/** The default stub: ITER-5 for consolidation prompts, tagged ITER-6 for the engine. */
function respondWithTraceTaggedSeeds(system: string, prompt: string): Record<string, unknown> {
  if (system.includes('focused-consolidation faculty')) return focusedOutput(prompt);
  const signalId = offeredSignalIds(prompt)[0] ?? 'sig_none';
  const tag = distinctTokens(signalId);
  const base = imaginationOutput(prompt) as { seeds: Array<Record<string, unknown>> };
  return {
    seeds: base.seeds.map((seed) => ({
      ...seed,
      hypothesis: `${seed.hypothesis} ${tag}`,
      mechanism: `${seed.mechanism} ${tag}`,
    })),
  };
}

function installStub(): void {
  const spy = vi.spyOn(llmService, 'extractJson').mockImplementation((async (
    system: string,
    prompt: string,
  ) => respond(system, prompt)) as never);
  spies.push(spy);
  spies.push(
    vi.spyOn(llmService, 'getServiceStatus').mockReturnValue({
      available: true,
      provider: 'stub',
      model: 'test-model',
      providers: ['stub(ready)'],
    }),
  );
}

function signalIdSet(trace: Record<string, any>): Set<string> {
  return new Set((trace.signals as Array<unknown>).map((_signal, index) => traceSignalId(String(trace.trace_id), index)));
}

function cloneTraceWithNewerId(trace: Record<string, any>, overrides: Record<string, unknown>): Record<string, any> {
  return { ...structuredClone(trace), ...overrides };
}

beforeEach(() => {
  db = new FakeDb();
  holder.db = db;
  respond = async (system, prompt) => respondWithTraceTaggedSeeds(system, prompt);
  for (const key of KNOBS) delete process.env[key];
  process.env.FOCUSED_IMAGINATION = '1';
  installStub();
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const key of KNOBS) delete process.env[key];
});

// ── A. module shape ─────────────────────────────────────────────────────────

describe('imagination module surface — one orchestrator, one engine', () => {
  it('exports runImaginationEngine from the engine and runImaginationCycle only from the orchestrator', () => {
    expect(typeof imaginationServiceModule.runImaginationEngine).toBe('function');
    expect('runImaginationCycle' in imaginationServiceModule).toBe(false);
    expect(typeof imaginationCycleModule.runImaginationCycle).toBe('function');
  });
});

// ── B. traceId scopes the trace the engine reads ────────────────────────────

describe('imagination engine — the trace is scoped by traceId', () => {
  it('reads the named trace A instead of the newest trace B, and falls back to newest when omitted', async () => {
    const scenario = await seedScenario(db);
    const traces = db.collection(TRACES).docs as Array<Record<string, any>>;
    const traceA = traces.find((row) => row.trace_id === scenario.traceId)!;
    expect(traceA).toBeTruthy();

    const traceB = cloneTraceWithNewerId(traceA, {
      trace_id: 'trace_newer_b',
      run_id: 'run_newer_b',
      cycle_id: 'cycle_newer_b',
      created_at: new Date(Date.parse(String(traceA.created_at)) + 60_000).toISOString(),
    });
    traces.push(traceB);

    const signalIdsA = signalIdSet(traceA);
    const signalIdsB = signalIdSet(traceB);
    // The two traces really do offer different signal ids.
    expect([...signalIdsA].some((id) => signalIdsB.has(id))).toBe(false);

    // Named trace A: the run completes against A, never the newer B.
    const scoped = await runImaginationEngine(db.asDb(), {
      userId: OPERATOR_USER,
      missionId: scenario.missionId,
      cycleId: 'cycle-trace-a',
      actorId: OPERATOR_USER,
      seed: 'trace-a-seed',
      traceId: scenario.traceId,
    });
    expect(scoped.status).toBe('completed');
    expect(scoped.run.trace_id).toBe(scenario.traceId);
    expect(scoped.seeds.length).toBeGreaterThan(0);
    for (const seed of scoped.seeds) {
      expect(seed.evidence_refs.some((ref) => signalIdsA.has(ref))).toBe(true);
      expect(seed.evidence_refs.some((ref) => signalIdsB.has(ref))).toBe(false);
    }
    const storedA = (db.collection(SEEDS).docs as Array<Record<string, any>>).filter(
      (row) => row.cycle_id === 'cycle-trace-a',
    );
    expect(storedA.length).toBeGreaterThan(0);
    for (const seed of storedA) {
      const refs = seed.evidence_refs as string[];
      expect(refs.some((ref) => signalIdsA.has(ref))).toBe(true);
      expect(refs.some((ref) => signalIdsB.has(ref))).toBe(false);
    }

    // Without traceId the engine keeps its newest-trace behaviour: B.
    const newest = await runImaginationEngine(db.asDb(), {
      userId: OPERATOR_USER,
      missionId: scenario.missionId,
      cycleId: 'cycle-trace-newest',
      actorId: OPERATOR_USER,
      seed: 'trace-newest-seed',
    });
    expect(newest.status).toBe('completed');
    expect(newest.run.trace_id).toBe('trace_newer_b');
    expect(newest.seeds.length).toBeGreaterThan(0);
    for (const seed of newest.seeds) {
      expect(seed.evidence_refs.some((ref) => signalIdsB.has(ref))).toBe(true);
      expect(seed.evidence_refs.some((ref) => signalIdsA.has(ref))).toBe(false);
    }
  });
});

// ── C. missing and cross-identity traceIds ──────────────────────────────────

describe('imagination engine — an unresolvable traceId is a clean failure', () => {
  it('rejects an unknown traceId with no_salience_trace naming it and writes no seeds', async () => {
    const scenario = await seedScenario(db);
    const error = await runImaginationEngine(db.asDb(), {
      userId: OPERATOR_USER,
      missionId: scenario.missionId,
      cycleId: 'cycle-missing-trace',
      actorId: OPERATOR_USER,
      seed: 'missing-trace-seed',
      traceId: 'trace_does_not_exist',
    }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(ImaginationError);
    expect((error as ImaginationError).code).toBe('no_salience_trace');
    expect((error as ImaginationError).message).toContain('trace_does_not_exist');
    expect((error as ImaginationError).message).toContain(scenario.missionId);
    expect(db.collection(SEEDS).docs).toHaveLength(0);
    expect(db.collection(RUNS).docs).toHaveLength(0);
  });

  it('does not find another identity’s trace by id', async () => {
    const scenario = await seedScenario(db);
    const error = await runImaginationEngine(db.asDb(), {
      userId: OTHER_USER,
      missionId: scenario.missionId,
      cycleId: 'cycle-foreign-trace',
      actorId: OTHER_USER,
      seed: 'foreign-trace-seed',
      traceId: scenario.traceId,
    }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(ImaginationError);
    expect((error as ImaginationError).code).toBe('no_salience_trace');
    expect((error as ImaginationError).message).toContain(scenario.traceId);
    expect(db.collection(SEEDS).docs).toHaveLength(0);
  });
});

// ── D. the orchestrator passes its OWN trace to the engine ──────────────────

describe('imagination cycle — the engine reads the trace the cycle produced', () => {
  it('passes its own focused trace to the engine even when a newer trace exists', async () => {
    const scenario = await seedScenario(db);
    const traces = db.collection(TRACES).docs as Array<Record<string, any>>;
    const traceA = traces.find((row) => row.trace_id === scenario.traceId)!;

    // A NEWER salience trace for the same mission: "whatever trace is newest"
    // would pick this one, not the one the cycle's focused consolidation makes.
    const decoyId = 'trace_newest_decoy';
    traces.push(
      cloneTraceWithNewerId(traceA, {
        trace_id: decoyId,
        run_id: 'run_newest_decoy',
        cycle_id: 'cycle_newest_decoy',
        created_at: '2099-01-01T00:00:00.000Z',
      }),
    );
    const decoy = traces.find((row) => row.trace_id === decoyId)!;
    const preCycleNewest = await newestTrace(db, OPERATOR_USER, SCENARIO_MISSION);
    expect(preCycleNewest?.trace_id).toBe(decoyId);

    const cycle = await runImaginationCycle(db.asDb(), {
      userId: OPERATOR_USER,
      missionId: SCENARIO_MISSION,
      force: true,
      actorId: OPERATOR_USER,
      caller: OWNER,
    });
    expect(cycle.status).toBe('ran');
    const cycleTraceId = cycle.trace_id;
    expect(cycleTraceId).toBeTruthy();
    expect(cycleTraceId).not.toBe(decoyId);

    // The cycle's own focused-consolidation run produced THAT trace.
    const focusedRun = (db.collection('focused_consolidation_runs').docs as Array<Record<string, any>>).find(
      (row) => row.cycle_id === `${cycle.cycle_id}:trace`,
    );
    expect(focusedRun).toBeTruthy();
    expect(focusedRun!.trace_id).toBe(cycleTraceId);

    const cycleTrace = traces.find((row) => row.trace_id === cycleTraceId)!;
    expect(cycleTrace).toBeTruthy();
    const cycleSignalIds = signalIdSet(cycleTrace);
    const decoySignalIds = signalIdSet(decoy);
    expect([...cycleSignalIds].some((id) => decoySignalIds.has(id))).toBe(false);

    // The imagination run stored for this cycle also read the cycle's trace.
    const runRow = (db.collection(RUNS).docs as Array<Record<string, any>>).find(
      (row) => row.cycle_id === cycle.cycle_id,
    );
    expect(runRow).toBeTruthy();
    expect(runRow!.trace_id).toBe(cycleTraceId);

    // Every admitted seed of the cycle cites the cycle trace's signal ids and
    // never the newer decoy's.
    const cycleSeeds = (db.collection(SEEDS).docs as Array<Record<string, any>>).filter(
      (row) => row.mission_id === SCENARIO_MISSION && row.cycle_id === cycle.cycle_id,
    );
    expect(cycleSeeds.length).toBeGreaterThan(0);
    for (const seed of cycleSeeds) {
      const refs = seed.evidence_refs as string[];
      expect(refs.some((ref) => cycleSignalIds.has(ref))).toBe(true);
      expect(refs.some((ref) => decoySignalIds.has(ref))).toBe(false);
    }
  });
});
