/**
 * F2.5: cognition-dashboard read-model service tests.
 *
 * Covers:
 *  - source assertions: the route is a thin Hono adapter (no get_database,
 *    no .collection(, no services/mission-cognition import) and imports the
 *    dashboard service;
 *  - gate-off paths: /status still reports the flags with the plane off, and
 *    data endpoints return the explicit plane-off reason (no back door);
 *  - trusted vs untrusted visibility: listMissions and per-mission reads scope
 *    untrusted callers to their own or shared missions, trusted callers see all;
 *  - pure helpers missionJson / changedFieldNames behave like the originals.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  getStatus,
  listMissions,
  getMissionOverview,
  rebuildOperations,
  missionJson,
  changedFieldNames,
  PLANE_OFF_REASON,
} from '../../src/services/orchestration/cognition-dashboard-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';
import type { MissionState } from '../../src/types/cognitive-control.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'operator', trusted: true };
const untrusted: CallerIdentity = { user_id: 'client-agent', trusted: false };

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const routesSource = readSource('src/routes/cognition-dashboard-routes.ts');

function seedMission(missionId: string, ownerId: string, sharedId?: string): void {
  FAKE_DB.collection('mission_states').docs.push({
    mission_id: missionId,
    title: `Mission ${missionId}`,
    intent: 'test',
    status: 'active',
    version: 1,
    authority_class: 'B',
    owner_id: ownerId,
    ...(sharedId ? { shared_id: sharedId } : {}),
    success_criteria: [],
    stop_conditions: [],
    created_at: '2026-09-20T00:00:00.000Z',
    updated_at: `2026-09-20T00:0${missionId.length}:00.000Z`,
  });
}

beforeEach(() => {
  FAKE_DB.reset();
  delete process.env.COGNITIVE_CONTROL_ENABLED;
  delete process.env.COGNITIVE_SCHEDULER_MODE;
  delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
});

afterEach(() => {
  delete process.env.COGNITIVE_CONTROL_ENABLED;
  delete process.env.COGNITIVE_SCHEDULER_MODE;
  delete process.env.COGNITIVE_ACTIVATION_KILL_SWITCH;
});

describe('source assertions — thin route adapter (F2.5)', () => {
  it('the route has no direct DB access and no mission-cognition/database imports', () => {
    expect(routesSource).not.toContain('get_database');
    expect(routesSource).not.toMatch(/\.collection\(/);
    expect(routesSource).not.toContain('services/mission-cognition');
    expect(routesSource).not.toContain('database/connection');
  });

  it('the route imports the dashboard read-model service and keeps the factory export', () => {
    expect(routesSource).toContain("from '../services/orchestration/cognition-dashboard-service.js'");
    expect(routesSource).toContain('export const createCognitionDashboardRoutes');
  });
});

describe('gate-off paths (COGNITIVE_CONTROL_ENABLED=off, no back door)', () => {
  it('getStatus reports the plane off while still returning the gate shape', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    seedMission('m1', 'operator');
    const result = await getStatus(trusted);
    expect(result.status).toBe(200);
    expect(result.body.plane).toBe('off');
    expect(result.body.scheduler_mode).toBe('off');
    expect(result.body.kill_switch).toBe(false);
    expect((result.body.evidence_gate as any).basis).toContain('threshold 50');
  });

  it('listMissions and mission views return the explicit plane-off reason', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    seedMission('m1', 'operator');
    const list = await listMissions(trusted);
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ plane: 'off', reason: PLANE_OFF_REASON, missions: [] });

    const overview = await getMissionOverview('m1', trusted);
    expect(overview.status).toBe(200);
    expect(overview.body).toEqual({ plane: 'off', reason: PLANE_OFF_REASON });
    expect(PLANE_OFF_REASON).toContain('no back door');
  });

  it('rebuild is refused with 403 when the plane is off, before any caller check', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    const res = await rebuildOperations(trusted, { mission_id: 'm1' });
    expect(res.status).toBe(403);
    expect((res.body.error as string)).toContain('no back door');
  });
});

describe('caller visibility scoping (trusted vs untrusted)', () => {
  it('trusted callers see every mission; untrusted callers see own + shared only', async () => {
    seedMission('m_own', 'client-agent');
    seedMission('m_shared', 'other-owner', 'my-team');
    seedMission('m_hidden', 'other-owner');

    const trustedList = await listMissions(trusted);
    expect(trustedList.status).toBe(200);
    expect(trustedList.body.plane).toBe('write');
    const trustedIds = (trustedList.body.missions as any[]).map(m => m.mission_id).sort();
    expect(trustedIds).toEqual(['m_hidden', 'm_own', 'm_shared']);

    const untrustedList = await listMissions(untrusted);
    expect(untrustedList.status).toBe(200);
    const untrustedIds = (untrustedList.body.missions as any[]).map(m => m.mission_id).sort();
    expect(untrustedIds).toEqual(['m_own', 'm_shared']);
  });

  it('per-mission reads return 404 for a mission the caller cannot see and 200 for a visible one', async () => {
    seedMission('m_own', 'client-agent');
    seedMission('m_hidden', 'other-owner');

    const hidden = await getMissionOverview('m_hidden', untrusted);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error).toBe('mission not found or not visible');

    const visible = await getMissionOverview('m_own', untrusted);
    expect(visible.status).toBe(200);
    expect((visible.body.mission as any).mission_id).toBe('m_own');
    expect(visible.body.checkpoint_basis).toContain('mission_state_versions');
  });
});

describe('custodian rebuild authority', () => {
  it('untrusted callers are refused with 403 and missing mission_id is a 400', async () => {
    seedMission('m1', 'operator');
    const denied = await rebuildOperations(untrusted, { mission_id: 'm1' });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toContain('trusted caller');

    const missing = await rebuildOperations(trusted, {});
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('mission_id required');
  });
});

describe('pure helpers', () => {
  it('missionJson maps a stored mission state and applies the documented defaults', () => {
    const state = {
      mission_id: 'm1',
      title: 'Title',
      intent: 'Intent',
      status: 'active',
      version: 3,
      authority_class: 'B',
      owner_id: 'operator',
      created_at: '2026-09-20T00:00:00.000Z',
      updated_at: '2026-09-20T00:10:00.000Z',
    } as unknown as MissionState;
    expect(missionJson(state)).toEqual({
      mission_id: 'm1',
      title: 'Title',
      intent: 'Intent',
      status: 'active',
      phase: null,
      version: 3,
      authority_class: 'B',
      owner_id: 'operator',
      shared_id: null,
      checkpoint_id: null,
      success_criteria: [],
      stop_conditions: [],
      created_at: '2026-09-20T00:00:00.000Z',
      updated_at: '2026-09-20T00:10:00.000Z',
    });

    const withValues = {
      ...state,
      phase: 'execution',
      shared_id: 'team-1',
      checkpoint_id: 'ckpt-9',
      success_criteria: [{ id: 's1' }],
      stop_conditions: ['budget exhausted'],
    } as unknown as MissionState;
    expect(missionJson(withValues)).toMatchObject({
      phase: 'execution',
      shared_id: 'team-1',
      checkpoint_id: 'ckpt-9',
      success_criteria: [{ id: 's1' }],
      stop_conditions: ['budget exhausted'],
    });
  });

  it('changedFieldNames compares over the union key set, sorted, ignoring _id and updated_at', () => {
    const a = {
      _id: 'id-a',
      mission_id: 'm1',
      version: 3,
      ledger_refs: ['x'],
      updated_at: '2026-09-20T00:00:00.000Z',
      removed_key: true,
    };
    const b = {
      _id: 'id-b',
      mission_id: 'm1',
      version: 4,
      ledger_refs: ['x'],
      updated_at: '2026-09-20T00:10:00.000Z',
      added_key: 'new',
    };
    expect(changedFieldNames(a, b)).toEqual(['added_key', 'removed_key', 'version']);
  });

  it('changedFieldNames treats missing and null as equal and reports identical objects as empty', () => {
    expect(changedFieldNames({ a: 1, b: undefined }, { a: 1, b: null })).toEqual([]);
    expect(changedFieldNames({ a: 1, b: 2 }, { a: 1, b: 2 })).toEqual([]);
  });
});
