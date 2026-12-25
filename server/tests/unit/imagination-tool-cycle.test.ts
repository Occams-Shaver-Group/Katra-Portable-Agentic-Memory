/**
 * F4.6 — `generate_imagination_seeds` goes through the cycle orchestrator.
 *
 * What is proved here, against the REAL services (only `llmService.extractJson`
 * is stubbed — no network, no provider):
 *
 *   A. the tool delegates to `runImaginationCycle`: a completed call returns the
 *      cycle summary, claims a terminal `imagination_cycles` row, persists the
 *      cycle state (cooldown set), compiles a Creative Baton and admits seeds;
 *   B. the cycle gates apply with the explicit tool call forcing only the
 *      plateau gate: the persisted cooldown refuses a second call with nothing
 *      written and no model call;
 *   C. the tool never promotes: even with the promotion flag on and a TRUSTED
 *      caller, the orchestrator runs with an untrusted identity, so the stored
 *      cycle reports `promoted: false` / `promotion_skipped: 'untrusted_caller'`
 *      and no promotion row exists;
 *   D. the engine-level knobs (seed, mode, disposition, max_llm_calls) are
 *      forwarded through the orchestrator to the run row;
 *   E. the existing negative surface (invalid arguments, untrusted non-owner
 *      `Not authorized`) is unchanged and writes nothing.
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
  defaultResponder,
  seedScenario,
} from '../helpers/imagination-scenario.js';
import { dispatchImaginationTool } from '../../src/services/processing/imagination-tools.js';
import {
  CREATIVE_BATON_COLLECTIONS,
  ensureCreativeBatonIndexes,
} from '../../src/services/processing/creative-baton-collections.js';
import { IMAGINATION_COLLECTIONS } from '../../src/services/processing/imagination-collections.js';
import { hashSeed } from '../../src/services/processing/imagination-operators.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const OWNER: CallerIdentity = { user_id: OPERATOR_USER, trusted: false };
const OTHER: CallerIdentity = { user_id: OTHER_USER, trusted: false };
const TRUSTED_OWNER: CallerIdentity = { user_id: OPERATOR_USER, trusted: true };

const CYCLES = CREATIVE_BATON_COLLECTIONS.cycles;
const STATES = CREATIVE_BATON_COLLECTIONS.cycleStates;
const BATONS = CREATIVE_BATON_COLLECTIONS.creativeBatons;
const PROMOTIONS = CREATIVE_BATON_COLLECTIONS.batonPromotions;
const SEEDS = IMAGINATION_COLLECTIONS.ideaSeeds;
const RUNS = IMAGINATION_COLLECTIONS.imaginationRuns;

/** Every knob this suite sets; cleared before and after each test. */
const KNOBS = [
  'FOCUSED_IMAGINATION',
  'CREATIVE_BATON_PROMOTION',
  'FOCUSED_IMAGINATION_MAX_SEEDS',
  'FOCUSED_IMAGINATION_MAX_OPERATORS',
  'FOCUSED_IMAGINATION_MAX_LLM_CALLS',
  'FOCUSED_IMAGINATION_MAX_TOKENS',
  'IMAGINATION_CYCLE_COOLDOWN_MS',
  'IMAGINATION_CYCLE_WINDOW_MS',
  'IMAGINATION_CYCLE_MAX_PER_WINDOW',
  'IMAGINATION_CYCLE_MAX_TOKENS_PER_WINDOW',
];

let db: FakeDb;
const spies: Array<{ mockRestore: () => void }> = [];
let prompts: string[] = [];

const cycles = () => db.collection(CYCLES).docs as Array<Record<string, any>>;
const states = () => db.collection(STATES).docs as Array<Record<string, any>>;
const batons = () => db.collection(BATONS).docs as Array<Record<string, any>>;
const promotions = () => db.collection(PROMOTIONS).docs as Array<Record<string, any>>;
const seeds = () => db.collection(SEEDS).docs as Array<Record<string, any>>;
const runs = () => db.collection(RUNS).docs as Array<Record<string, any>>;
const llmCalls = () => prompts.length;

function txt(result: Array<{ type: string; text: string }>): string {
  return result.map((row) => row.text).join('\n');
}

beforeEach(() => {
  db = new FakeDb();
  holder.db = db;
  prompts = [];
  for (const key of KNOBS) delete process.env[key];
  process.env.FOCUSED_IMAGINATION = '1';
  const spy = vi.spyOn(llmService, 'extractJson').mockImplementation((async (
    system: string,
    prompt: string,
  ) => {
    prompts.push(prompt);
    return defaultResponder(system, prompt);
  }) as never);
  spies.push(spy);
  spies.push(
    vi.spyOn(llmService, 'getServiceStatus').mockReturnValue({
      available: true,
      provider: 'stub',
      model: 'test-model',
      providers: ['stub(ready)'],
    }),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  for (const key of KNOBS) delete process.env[key];
  vi.useRealTimers();
});

// ── A. the tool runs through the orchestrator ───────────────────────────────

describe('generate_imagination_seeds — routed through the cycle orchestrator', () => {
  it('runs one cycle, records the cycle/state/baton and admits seeds', async () => {
    await seedScenario(db, { candidates: 0 });

    const result = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-1', max_llm_calls: 1 },
      OWNER,
    );
    const body = txt(result);

    expect(body).toContain('Imagination cycle complete');
    expect(body).toContain('Rejections');
    expect(body.toLowerCase()).toContain('nothing is promoted');

    // The orchestrator claimed and completed a cycle row for the requested id.
    const cycle = cycles().find((row) => row.cycle_id === 'tool-cycle-1');
    expect(cycle).toBeDefined();
    expect(cycle!.status).toBe('completed');
    expect(cycle!.completed_at).toBeTruthy();
    expect(cycle!.user_id).toBe(OPERATOR_USER);
    expect(cycle!.mission_id).toBe(SCENARIO_MISSION);
    expect(cycle!.forced).toBe(true);
    expect(cycle!.trace_id).toBeTruthy();

    // Persisted state: the cooldown is set and names the last cycle.
    const state = states().find((row) => row.user_id === OPERATOR_USER && row.mission_id === SCENARIO_MISSION);
    expect(state).toBeDefined();
    expect(state!.cycle_count).toBe(1);
    expect(state!.last_cycle_id).toBe('tool-cycle-1');
    expect(typeof state!.cooldown_until).toBe('string');
    expect(Number.isFinite(Date.parse(String(state!.cooldown_until)))).toBe(true);

    // A Creative Baton was compiled for the cycle.
    expect(batons()).toHaveLength(1);
    expect(cycle!.baton_id).toBe(batons()[0].baton_id);
    expect(cycle!.baton_id).toBeTruthy();

    // Seeds were admitted into the idea archive.
    const admitted = seeds().filter((row) => row.state === 'admitted');
    expect(admitted.length).toBeGreaterThan(0);
    expect(admitted.every((row) => row.user_id === OPERATOR_USER)).toBe(true);
    expect(admitted.every((row) => row.mission_id === SCENARIO_MISSION)).toBe(true);
    expect(admitted.every((row) => row.cycle_id === 'tool-cycle-1')).toBe(true);
  });
});

// ── B. the gates apply (force is plateau-only) ──────────────────────────────

describe('generate_imagination_seeds — cycle gates hold with force: true', () => {
  it('a second call is refused by the persisted cooldown and writes nothing', async () => {
    await seedScenario(db, { candidates: 0 });
    const first = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-1', max_llm_calls: 1 },
      OWNER,
    );
    expect(txt(first)).toContain('Imagination cycle complete');

    const seedsBefore = seeds().length;
    const cyclesBefore = cycles().length;
    const callsBefore = llmCalls();

    const second = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-2', max_llm_calls: 1 },
      OWNER,
    );
    const body = txt(second);

    expect(body).toContain('⏭️ skipped — cooldown');
    expect(body).toContain('Cooldown remaining');
    expect(body).toContain('Nothing was written');

    // Nothing new was written and no model call was made.
    expect(seeds().length).toBe(seedsBefore);
    expect(cycles().length).toBe(cyclesBefore);
    expect(cycles().some((row) => row.cycle_id === 'tool-cycle-2')).toBe(false);
    expect(llmCalls()).toBe(callsBefore);
  });

  it('a budget refusal is also reported as skipped', async () => {
    await seedScenario(db, { candidates: 0 });
    process.env.IMAGINATION_CYCLE_MAX_PER_WINDOW = '1';
    await ensureCreativeBatonIndexes(db.asDb());
    const now = new Date().toISOString();
    db.collection(STATES).docs.push({
      schema_version: '1.0',
      user_id: OPERATOR_USER,
      mission_id: SCENARIO_MISSION,
      cycle_count: 1,
      last_ordinal: 1,
      window_started_at: now,
      cycles_in_window: 1,
      tokens_in_window: 10,
      cooldown_until: null,
      last_run_at: null,
      last_cycle_id: null,
      last_baton_id: null,
      last_stop_reason: null,
      last_new_cells: 0,
      consecutive_no_new_cells: 0,
      novelty_history: [],
      updated_at: now,
    });
    const callsBefore = llmCalls();

    const result = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-budget', max_llm_calls: 1 },
      OWNER,
    );
    const body = txt(result);

    expect(body).toContain('⏭️ skipped — budget_cycles');
    expect(body).toContain('Budget (window)');
    expect(body).toContain('Nothing was written');
    expect(cycles()).toHaveLength(0);
    expect(batons()).toHaveLength(0);
    expect(llmCalls()).toBe(callsBefore);
  });
});

// ── C. never promotes ───────────────────────────────────────────────────────

describe('generate_imagination_seeds — never promotes', () => {
  it('with the promotion flag on and a trusted caller, the tool runs untrusted and skips promotion', async () => {
    await seedScenario(db, { candidates: 0 });
    process.env.CREATIVE_BATON_PROMOTION = '1';

    const result = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-promote', max_llm_calls: 1 },
      TRUSTED_OWNER,
    );
    const body = txt(result);

    expect(body).toContain('Imagination cycle complete');
    expect(body).toContain('nothing is promoted');
    expect(body).toContain('untrusted_caller');

    const cycle = cycles().find((row) => row.cycle_id === 'tool-cycle-promote');
    expect(cycle).toBeDefined();
    expect(cycle!.promoted).toBe(false);
    expect(cycle!.promotion_id).toBeNull();
    expect(cycle!.promotion_skipped).toBe('untrusted_caller');

    expect(promotions()).toHaveLength(0);
    expect(batons()).toHaveLength(1);
    expect(batons()[0].shared_id).toBeUndefined();
  });
});

// ── D. engine pass-through ──────────────────────────────────────────────────

describe('generate_imagination_seeds — engine overrides pass through', () => {
  it('forwards seed, mode, disposition and max_llm_calls to the run row', async () => {
    await seedScenario(db, { candidates: 0 });

    const result = await dispatchImaginationTool(
      'generate_imagination_seeds',
      {
        mission_id: SCENARIO_MISSION,
        cycle_id: 'tool-cycle-pass',
        seed: 'tool-seed',
        mode: 'explore',
        disposition: 'curious',
        max_llm_calls: 1,
      },
      OWNER,
    );
    const body = txt(result);
    expect(body).toContain('Imagination cycle complete');

    const run = runs().find((row) => row.cycle_id === 'tool-cycle-pass');
    expect(run).toBeDefined();
    expect(run!.cycle_id).toBe('tool-cycle-pass');
    expect(run!.seed_source).toBe('tool-seed');
    expect(run!.prng_seed).toBe(hashSeed('tool-seed'));
    expect(run!.mode).toBe('explore');
    expect(run!.disposition).toBe('curious');
    expect(run!.budget.max_llm_calls).toBe(1);
    expect(run!.llm_calls_actual).toBeLessThanOrEqual(1);

    // The cycle row points at that run, and the rendered summary reports it.
    const cycle = cycles().find((row) => row.cycle_id === 'tool-cycle-pass');
    expect(cycle).toBeDefined();
    expect(cycle!.imagination_run_id).toBe(run!.run_id);
    expect(cycle!.counts.seeds_admitted).toBeGreaterThan(0);
    expect(body).toContain(String(run!.run_id));
  });

  it('still refuses an untrusted non-owner before any cycle work and writes nothing', async () => {
    await seedScenario(db, { candidates: 0 });
    const callsBefore = llmCalls();

    const denied = await dispatchImaginationTool(
      'generate_imagination_seeds',
      { mission_id: SCENARIO_MISSION, cycle_id: 'tool-cycle-security', max_llm_calls: 1 },
      OTHER,
    );
    expect(txt(denied)).toContain('Not authorized');
    expect(cycles()).toHaveLength(0);
    expect(states()).toHaveLength(0);
    expect(batons()).toHaveLength(0);
    expect(seeds()).toHaveLength(0);
    expect(runs()).toHaveLength(0);
    expect(llmCalls()).toBe(callsBefore);
  });
});
