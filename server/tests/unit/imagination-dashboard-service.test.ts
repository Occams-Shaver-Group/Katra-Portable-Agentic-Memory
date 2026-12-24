/**
 * F2.6: imagination-dashboard read-model service tests.
 *
 * Covers:
 *  - source assertions: the route is a thin Hono adapter (no get_database, no
 *    .collection(, no processing/mission-cognition/database imports), the
 *    service exports every endpoint function and the pure scope helpers, and
 *    the route re-exports the same helper function identities and constants;
 *  - the pure scope helpers behave as before for trusted/untrusted callers,
 *    named reads, all-identities reads and parameter precedence;
 *  - gate-off paths state the flag reason explicitly (FOCUSED_IMAGINATION and
 *    COGNITIVE_TEAM_ALLOCATION) with status 200;
 *  - service-level reads return `{ status, body }` against the fake Mongo
 *    without a live database, including caller pinning and privacy indicators.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';
import * as routeModule from '../../src/routes/imagination-dashboard-routes.js';
import * as service from '../../src/services/orchestration/imagination-dashboard-service.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'operator', trusted: true };
const untrusted: CallerIdentity = { user_id: 'client-agent', trusted: false };

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string => readFileSync(join(here, '../..', rel), 'utf8');

const routesSource = readSource('src/routes/imagination-dashboard-routes.ts');
const serviceSource = readSource('src/services/orchestration/imagination-dashboard-service.ts');

beforeEach(() => {
  FAKE_DB.reset();
  delete process.env.FOCUSED_IMAGINATION;
  delete process.env.COGNITIVE_TEAM_ALLOCATION;
  delete process.env.CREATIVE_BATON_PROMOTION;
});

afterEach(() => {
  delete process.env.FOCUSED_IMAGINATION;
  delete process.env.COGNITIVE_TEAM_ALLOCATION;
  delete process.env.CREATIVE_BATON_PROMOTION;
});

function seedCycle(cycleId = 'cyc_f26', userId = 'operator'): void {
  FAKE_DB.collection('imagination_cycles').docs.push({
    cycle_id: cycleId,
    user_id: userId,
    mission_id: 'm_f26',
    mission_version: 1,
    trigger: 'plateau',
    actor_id: userId,
    forced: false,
    status: 'completed',
    stop_reason: 'completed',
    stop_conditions: [],
    plateau: [],
    counts: { seeds_generated: 1, seeds_admitted: 1, seeds_rejected: 0, new_cells: 1, cells_total: 2 },
    budget: { tokens_spent_this_cycle: 7 },
    created_at: '2026-09-20T00:00:00.000Z',
  });
}

describe('source assertions — thin route adapter (F2.6)', () => {
  it('the route has no direct DB access and no forbidden service imports', () => {
    expect(routesSource).not.toContain('get_database');
    expect(routesSource).not.toMatch(/\.collection\(/);
    expect(routesSource).not.toContain('database/connection');
    expect(routesSource).not.toContain('services/processing/');
    expect(routesSource).not.toContain('services/mission-cognition/');
    expect(routesSource).not.toContain('services/integration/');
  });

  it('the route imports the read-model service and keeps the factory export', () => {
    expect(routesSource).toContain("from '../services/orchestration/imagination-dashboard-service.js'");
    expect(routesSource).toContain('export const createImaginationDashboardRoutes');
  });

  it('the service exports one function per endpoint plus the scope helpers and constants', () => {
    for (const fn of [
      'getOverview',
      'getCycles',
      'getCycleDetail',
      'getTraces',
      'getArchive',
      'getBatons',
      'getTeam',
      'getMetrics',
      'getExperiments',
      'compareExperiments',
      'recordObservation',
      'getRollout',
      'resolveViewScope',
      'resolveIdentityScope',
    ]) {
      expect(typeof (service as Record<string, unknown>)[fn], `${fn} is not exported`).toBe('function');
      expect(serviceSource, `export ${fn} missing`).toMatch(new RegExp(`export (async )?function ${fn}\\(`));
    }
    expect(service.IMAGINATION_FLAG).toBe('FOCUSED_IMAGINATION');
    expect(service.TEAM_FLAG).toBe('COGNITIVE_TEAM_ALLOCATION');
    expect(service.OBSERVATION_WRITE_PATH).toBe('/experiments/observations');
    expect(serviceSource).toContain('get_database');
  });

  it('the route re-exports the same helper function identities and constant values', () => {
    expect(routeModule.resolveViewScope).toBe(service.resolveViewScope);
    expect(routeModule.resolveIdentityScope).toBe(service.resolveIdentityScope);
    expect(routeModule.IMAGINATION_FLAG).toBe(service.IMAGINATION_FLAG);
    expect(routeModule.TEAM_FLAG).toBe(service.TEAM_FLAG);
    expect(routeModule.OBSERVATION_WRITE_PATH).toBe(service.OBSERVATION_WRITE_PATH);
  });

  it('the POST registration stays after every GET and no write call appears before it', () => {
    const postStart = routesSource.indexOf('router.post(');
    expect(postStart).toBeGreaterThan(-1);
    expect(postStart).toBeGreaterThan(routesSource.lastIndexOf('router.get('));
    const beforePost = routesSource.slice(0, postStart);
    for (const forbidden of [
      'insertOne(',
      'updateOne(',
      'deleteOne(',
      'updateMany(',
      'deleteMany(',
      'promoteCreativeBaton(',
      'runImaginationCycle(',
      'assignMode(',
      'recordExperimentObservation(',
      'registerExperiment(',
    ]) {
      expect(beforePost, `${forbidden} appears on a GET path`).not.toContain(forbidden);
    }
  });
});

describe('pure scope helpers', () => {
  it('pins an untrusted caller to its own identity, ignoring user_id and all_identities', () => {
    const scope = service.resolveViewScope(untrusted, 'operator', '1');
    expect(scope).toEqual({ kind: 'caller', userId: 'client-agent', filter: { user_id: 'client-agent' } });
  });

  it('pins a trusted caller to its own identity by default', () => {
    const scope = service.resolveViewScope(trusted, undefined, undefined);
    expect(scope).toEqual({ kind: 'caller', userId: 'operator', filter: { user_id: 'operator' } });
  });

  it('lets a trusted caller name one identity, or read all identities with all_identities=1', () => {
    const named = service.resolveViewScope(trusted, ' agent-a ', undefined);
    expect(named).toEqual({ kind: 'named', userId: 'agent-a', filter: { user_id: 'agent-a' } });

    for (const raw of ['1', 'true', 'TRUE', 'yes', ' Yes ']) {
      const all = service.resolveViewScope(trusted, undefined, raw);
      expect(all, `all_identities=${raw}`).toEqual({ kind: 'all', userId: null, filter: {} });
    }
    for (const raw of ['0', 'false', 'on', 'definitely-on', '']) {
      const scope = service.resolveViewScope(trusted, undefined, raw);
      expect(scope, `all_identities=${raw}`).toEqual({ kind: 'caller', userId: 'operator', filter: { user_id: 'operator' } });
    }
  });

  it('honours the narrower instruction when both user_id and all_identities are supplied', () => {
    const scope = service.resolveViewScope(trusted, 'agent-b', '1');
    expect(scope).toEqual({ kind: 'named', userId: 'agent-b', filter: { user_id: 'agent-b' } });
  });

  it('resolveIdentityScope never offers the all-identities widening', () => {
    expect(service.resolveIdentityScope(trusted, 'agent-a')).toEqual({
      kind: 'named',
      userId: 'agent-a',
      filter: { user_id: 'agent-a' },
    });
    expect(service.resolveIdentityScope(trusted, undefined)).toEqual({
      kind: 'caller',
      userId: 'operator',
      filter: { user_id: 'operator' },
    });
    expect(service.resolveIdentityScope(untrusted, 'agent-a')).toEqual({
      kind: 'caller',
      userId: 'client-agent',
      filter: { user_id: 'client-agent' },
    });
  });
});

describe('gate-off paths (stated reason, no back door)', () => {
  it('every imagination read returns plane off with the FOCUSED_IMAGINATION reason', async () => {
    const overview = await service.getOverview(trusted, {});
    expect(overview.status).toBe(200);
    expect(overview.body.plane).toBe('off');
    expect((overview.body.flag as any).name).toBe('FOCUSED_IMAGINATION');
    expect((overview.body.flag as any).on).toBe(false);
    expect(String(overview.body.reason)).toContain('FOCUSED_IMAGINATION=off');
    expect(overview.body.missions).toEqual([]);

    const traces = await service.getTraces(untrusted, {});
    expect(traces.status).toBe(200);
    expect(traces.body.plane).toBe('off');
    expect(String(traces.body.reason)).toContain('FOCUSED_IMAGINATION=off');
    expect(traces.body.traces).toEqual([]);
  });

  it('the team view returns plane off with the COGNITIVE_TEAM_ALLOCATION reason', async () => {
    const team = await service.getTeam(trusted, {});
    expect(team.status).toBe(200);
    expect(team.body.plane).toBe('off');
    expect((team.body.flag as any).name).toBe('COGNITIVE_TEAM_ALLOCATION');
    expect(String(team.body.reason)).toContain('COGNITIVE_TEAM_ALLOCATION=off');
    expect(team.body.modes).toEqual([]);
  });
});

describe('service-level reads return { status, body } against the fake Mongo', () => {
  it('getOverview reports the mission summary and privacy indicator for the caller', async () => {
    process.env.FOCUSED_IMAGINATION = '1';
    seedCycle();

    const result = await service.getOverview(trusted, {});
    expect(result.status).toBe(200);
    expect(result.body.plane).toBe('on');
    expect(result.body.identity).toBe('operator');
    expect(result.body.scope).toEqual({ kind: 'caller', identities: 1 });
    const missions = result.body.missions as Array<Record<string, any>>;
    expect(missions).toHaveLength(1);
    expect(missions[0]).toMatchObject({ user_id: 'operator', mission_id: 'm_f26', cycles: 1, admitted_total: 1 });
    expect(result.body.counts).toMatchObject({ cycles: 1, missions: 1 });
    expect((result.body.privacy as any).raw_reflections_included).toBe(false);
    expect((result.body.privacy as any).scope).toBe('private');
    expect(result.body.reason).toBeNull();
  });

  it('getCycles pins an untrusted caller to its own identity', async () => {
    process.env.FOCUSED_IMAGINATION = '1';
    seedCycle('cyc_owner', 'operator');

    const foreign = await service.getCycles(untrusted, { user_id: 'operator' });
    expect(foreign.status).toBe(200);
    expect(foreign.body.identity).toBe('client-agent');
    expect(foreign.body.cycles).toEqual([]);
    expect(String(foreign.body.reason)).toContain('no cycle matches this query');

    const own = await service.getCycles(trusted, { mission_id: 'm_f26' });
    expect(own.body.cycles as unknown[]).toHaveLength(1);
  });

  it('getCycleDetail returns the stored cycle and a stated reason when no seeds exist', async () => {
    process.env.FOCUSED_IMAGINATION = '1';
    seedCycle('cyc_detail');

    const found = await service.getCycleDetail('cyc_detail', trusted, {});
    expect(found.status).toBe(200);
    expect((found.body.cycle as any).cycle_id).toBe('cyc_detail');
    expect(String(found.body.reason)).toContain('recorded no seed rows');

    const hidden = await service.getCycleDetail('cyc_detail', untrusted, {});
    expect(hidden.body.cycle).toBeNull();
    expect(String(hidden.body.reason)).toContain('no cycle with this id is visible to this caller');
  });

  it('compareExperiments requires an experiment_id (status 400) and returns 404 for an unknown one', async () => {
    process.env.FOCUSED_IMAGINATION = '1';

    const missing = await service.compareExperiments(undefined, trusted, {});
    expect(missing.status).toBe(400);
    expect(String(missing.body.reason)).toContain('experiment_id is required');

    const unknown = await service.compareExperiments(undefined, trusted, { experiment_id: 'does-not-exist' });
    expect(unknown.status).toBe(404);
    expect(String(unknown.body.reason)).toContain('no experiment does-not-exist');
  });

  it('recordObservation refuses an untrusted caller with 403 and writes nothing', async () => {
    process.env.FOCUSED_IMAGINATION = '1';
    const result = await service.recordObservation(untrusted, {
      experiment_id: 'impexp_any',
      arm: 'control',
      metric: 'useful_novelty_rate',
      value: 1,
      n: 5,
    });
    expect(result.status).toBe(403);
    expect((result.body as any).code).toBe('untrusted_caller');
    expect((result.body as any).scope).toEqual({ kind: 'caller', identities: 1 });
    expect(FAKE_DB.collection('imagination_experiments').docs).toEqual([]);
    expect(FAKE_DB.collection('custodian_audit').docs).toEqual([]);
  });

  it('getRollout reports the measured flags, kill switches and scoped deprecation telemetry', async () => {
    process.env.FOCUSED_IMAGINATION = '1';

    const result = await service.getRollout(trusted, {});
    expect(result.status).toBe(200);
    expect(result.body.plane).toBeDefined();
    const flags = result.body.flags as Array<Record<string, any>>;
    expect(flags.find((flag) => flag.name === 'FOCUSED_IMAGINATION')?.on).toBe(true);
    expect(flags.find((flag) => flag.name === 'COGNITIVE_TEAM_ALLOCATION')?.on).toBe(false);
    const killSwitches = result.body.kill_switches as Array<Record<string, any>>;
    expect(killSwitches.map((row) => row.name)).toEqual([
      'COGNITIVE_ACTIVATION_KILL_SWITCH',
      'COGNITIVE_CONTROL_ENABLED',
    ]);
    expect(result.body.scope).toEqual({ kind: 'caller', identities: 1 });
    expect((result.body.deprecation_telemetry as any).scope).toEqual({ kind: 'caller', identities: 1 });
    expect(result.body.descriptor_space).toBeDefined();
  });
});
