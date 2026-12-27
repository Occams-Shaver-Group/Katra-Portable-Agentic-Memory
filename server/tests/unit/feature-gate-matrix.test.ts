/**
 * Unit tests: feature-gate matrix (F6.8).
 *
 * One hermetic matrix over every existing configuration gate in the server:
 * how each gate parses its env value (default + on/off) and that switching it
 * off/on actually gates the behaviour it claims to gate. Every env key touched
 * is saved before the suite and restored exactly afterwards.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { cognitiveControlMode } from '../../src/services/mission-cognition/index.js';
import {
  schedulerMode,
  envSchedulerMode,
  killSwitchActive,
  setRuntimeSchedulerMode,
  resetRuntimeSchedulerMode,
} from '../../src/services/mission-cognition/scheduler-mode.js';
import { focusedImaginationEnabled } from '../../src/services/processing/focused-consolidation-service.js';
import { creativeBatonPromotionEnabled } from '../../src/services/processing/creative-baton-compiler.js';
import { cognitiveTeamAllocationEnabled } from '../../src/services/processing/cognitive-mode-service.js';
import { agmtAffectConfig } from '../../src/services/integration/agmt-affect-client.js';
import { isMultiTenant } from '../../src/kernel/tenant/tenant-context.js';
import {
  registerLoop,
  startRegisteredLoops,
  stopRegisteredLoops,
  clearRegisteredLoops,
} from '../../src/kernel/scheduler/registry.js';
import {
  registerDataMigration,
  clearRegisteredDataMigrations,
  runRegisteredDataMigrations,
} from '../../src/kernel/bootstrap/data-migrations.js';
import { MemoryDecayService } from '../../src/services/memory/memory-decay-service.js';
import { DEFAULT_USER_ID, DEFAULT_SHARED_ID } from '../../src/kernel/config/defaults.js';
import { FakeDb } from '../helpers/fake-mongo.js';

const IMPORT_TIME_KATRA_USER_ID = process.env.KATRA_USER_ID;

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string => readFileSync(join(here, '../..', rel), 'utf8');
const runtimeSource = readSource('src/composition/runtime.ts');

const ENV_KEYS = [
  'COGNITIVE_CONTROL_ENABLED',
  'COGNITIVE_SCHEDULER_MODE',
  'COGNITIVE_ACTIVATION_KILL_SWITCH',
  'FOCUSED_IMAGINATION',
  'CREATIVE_BATON_PROMOTION',
  'COGNITIVE_TEAM_ALLOCATION',
  'KATRA_AFFECT_ENABLED',
  'AGMT_AFFECT_LANE',
  'MULTI_TENANT',
  'KATRA_DISABLE_SCHEDULERS',
  'KATRA_DISABLE_DATA_MIGRATIONS',
  'KATRA_DISABLE_DECAY_MAINTENANCE',
  'KATRA_DECAY_MAINTENANCE_INTERVAL_MS',
  'KATRA_ENABLE_DEBUG_ENDPOINTS',
  'KATRA_USER_ID',
  'MCP_API_KEY',
  'ADMIN_API_KEY',
  'KATRA_API_KEY',
  'BACKUP_MCP_KEYS',
] as const;

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetRuntimeSchedulerMode();
  clearRegisteredLoops();
  clearRegisteredDataMigrations();
  MemoryDecayService.get_instance().stopDecayMaintenance();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetRuntimeSchedulerMode();
  clearRegisteredLoops();
  clearRegisteredDataMigrations();
  MemoryDecayService.get_instance().stopDecayMaintenance();
  vi.useRealTimers();
});

// ── 1. Cognitive control plane ──────────────────────────────────────
describe('cognitiveControlMode gate (COGNITIVE_CONTROL_ENABLED)', () => {
  it('defaults to write when unset', () => {
    expect(cognitiveControlMode()).toBe('write');
  });

  it('parses read and write', () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'read';
    expect(cognitiveControlMode()).toBe('read');
    process.env.COGNITIVE_CONTROL_ENABLED = 'write';
    expect(cognitiveControlMode()).toBe('write');
  });

  it('parses off explicitly', () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    expect(cognitiveControlMode()).toBe('off');
  });

  it('fails closed to off for empty and unknown values', () => {
    for (const value of ['', 'bogus']) {
      process.env.COGNITIVE_CONTROL_ENABLED = value;
      expect(cognitiveControlMode(), `COGNITIVE_CONTROL_ENABLED=${JSON.stringify(value)}`).toBe('off');
    }
  });
});

// ── 2. Scheduler-mode ladder + kill switch ──────────────────────────
describe('scheduler-mode ladder (COGNITIVE_SCHEDULER_MODE)', () => {
  it('defaults to off', () => {
    expect(schedulerMode()).toBe('off');
    expect(envSchedulerMode()).toBe('off');
    expect(killSwitchActive()).toBe(false);
  });

  it('maps shadow / recommend / allocate_internal to themselves', () => {
    for (const mode of ['shadow', 'recommend', 'allocate_internal'] as const) {
      process.env.COGNITIVE_SCHEDULER_MODE = mode;
      expect(envSchedulerMode()).toBe(mode);
      expect(schedulerMode()).toBe(mode);
    }
  });

  it('fails closed to off for allocate_gated and unknown values', () => {
    for (const value of ['allocate_gated', 'turbo']) {
      process.env.COGNITIVE_SCHEDULER_MODE = value;
      expect(schedulerMode(), `COGNITIVE_SCHEDULER_MODE=${value}`).toBe('off');
      expect(envSchedulerMode(), `COGNITIVE_SCHEDULER_MODE=${value}`).toBe('off');
    }
  });

  it('is case-insensitive', () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'SHADOW';
    expect(schedulerMode()).toBe('shadow');
    expect(envSchedulerMode()).toBe('shadow');
  });

  it('COGNITIVE_ACTIVATION_KILL_SWITCH=1 forces off even at the highest mode', () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'allocate_internal';
    process.env.COGNITIVE_ACTIVATION_KILL_SWITCH = '1';
    expect(killSwitchActive()).toBe(true);
    expect(envSchedulerMode()).toBe('off');
    expect(schedulerMode()).toBe('off');

    // A runtime override cannot open the gate either — kill switch wins first.
    setRuntimeSchedulerMode('allocate_internal');
    expect(schedulerMode()).toBe('off');
    resetRuntimeSchedulerMode();
  });

  it('kill switch unset or 0 stays inactive', () => {
    process.env.COGNITIVE_SCHEDULER_MODE = 'allocate_internal';
    expect(killSwitchActive()).toBe(false);
    expect(schedulerMode()).toBe('allocate_internal');

    process.env.COGNITIVE_ACTIVATION_KILL_SWITCH = '0';
    expect(killSwitchActive()).toBe(false);
    expect(schedulerMode()).toBe('allocate_internal');
    expect(envSchedulerMode()).toBe('allocate_internal');
  });
});

// ── 3. Imagination / creative baton / cognitive team flags ──────────
const truthyFlagFns = [
  {
    name: 'focusedImaginationEnabled',
    envKey: 'FOCUSED_IMAGINATION',
    fn: focusedImaginationEnabled,
  },
  {
    name: 'creativeBatonPromotionEnabled',
    envKey: 'CREATIVE_BATON_PROMOTION',
    fn: creativeBatonPromotionEnabled,
  },
  {
    name: 'cognitiveTeamAllocationEnabled',
    envKey: 'COGNITIVE_TEAM_ALLOCATION',
    fn: cognitiveTeamAllocationEnabled,
  },
] as const;

for (const { name, envKey, fn } of truthyFlagFns) {
  describe(`${name} gate (${envKey})`, () => {
    it('defaults to false when unset', () => {
      expect(fn()).toBe(false);
    });

    it('is true for 1 / true / yes and whitespace/case variants', () => {
      for (const value of ['1', 'true', 'yes', '  TRUE ', 'True', 'YES']) {
        process.env[envKey] = value;
        expect(fn(), `${envKey}=${JSON.stringify(value)}`).toBe(true);
      }
    });

    it('is false for 0 / no / empty / bogus', () => {
      for (const value of ['0', 'no', '', 'bogus']) {
        process.env[envKey] = value;
        expect(fn(), `${envKey}=${JSON.stringify(value)}`).toBe(false);
      }
    });
  });
}

// ── 4. Affect connector gate ────────────────────────────────────────
describe('affect connector gate (KATRA_AFFECT_ENABLED / AGMT_AFFECT_LANE)', () => {
  it('defaults to disabled when KATRA_AFFECT_ENABLED is unset', () => {
    expect(agmtAffectConfig().enabled).toBe(false);
  });

  it('is enabled when KATRA_AFFECT_ENABLED=1 and AGMT_AFFECT_LANE is unset', () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    expect(agmtAffectConfig().enabled).toBe(true);

    process.env.AGMT_AFFECT_LANE = '1';
    expect(agmtAffectConfig().enabled).toBe(true);
  });

  it("is disabled when AGMT_AFFECT_LANE='0' even with KATRA_AFFECT_ENABLED=1", () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.AGMT_AFFECT_LANE = '0';
    expect(agmtAffectConfig().enabled).toBe(false);
  });

  it("is disabled when KATRA_AFFECT_ENABLED='0'", () => {
    process.env.KATRA_AFFECT_ENABLED = '0';
    expect(agmtAffectConfig().enabled).toBe(false);
  });
});

// ── 5. Multi-tenant gate ────────────────────────────────────────────
describe('isMultiTenant gate (MULTI_TENANT)', () => {
  it('is false when unset', () => {
    expect(isMultiTenant()).toBe(false);
  });

  it("is false for '1' (only the exact string 'true' enables it)", () => {
    process.env.MULTI_TENANT = '1';
    expect(isMultiTenant()).toBe(false);
  });

  it("is true for 'true'", () => {
    process.env.MULTI_TENANT = 'true';
    expect(isMultiTenant()).toBe(true);
  });
});

// ── 6. Scheduler kill switch ────────────────────────────────────────
describe('scheduler kill switch (KATRA_DISABLE_SCHEDULERS)', () => {
  it('starts a registered loop when unset', async () => {
    const start = vi.fn();
    registerLoop({ name: 'gate-probe', start, stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(status['gate-probe']).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    await stopRegisteredLoops();
  });

  it("also starts for '0' (not a disable value)", async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = '0';
    const start = vi.fn();
    registerLoop({ name: 'gate-probe', start, stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(status['gate-probe']).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    await stopRegisteredLoops();
  });

  it("starts nothing when '1'", async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = '1';
    const start = vi.fn();
    registerLoop({ name: 'gate-probe', start, stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(status['gate-probe']).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("starts nothing when 'true'", async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = 'true';
    const start = vi.fn();
    registerLoop({ name: 'gate-probe', start, stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(status['gate-probe']).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
});

// ── 7. Data-migration kill switch ───────────────────────────────────
describe('data-migration kill switch (KATRA_DISABLE_DATA_MIGRATIONS)', () => {
  const report = { scanned: 1, migrated: 0, skipped: 0, conflicts: 0 };

  function registerProbe() {
    const run = vi.fn(async () => report);
    registerDataMigration({ id: 'gate-migration', description: 'probe', run });
    return run;
  }

  it("skips every migration, calls no run, and writes no ledger row when '1'", async () => {
    process.env.KATRA_DISABLE_DATA_MIGRATIONS = '1';
    const db = new FakeDb();
    const run = registerProbe();

    const result = await runRegisteredDataMigrations(db.asDb());

    expect(result.ran).toEqual([]);
    expect(result.skipped).toEqual(['gate-migration']);
    expect(result.entries).toEqual([{ id: 'gate-migration', status: 'skipped' }]);
    expect(run).not.toHaveBeenCalled();
    expect(db.collection('data_migrations').docs).toHaveLength(0);
  });

  it("also skips when 'true'", async () => {
    process.env.KATRA_DISABLE_DATA_MIGRATIONS = 'true';
    const db = new FakeDb();
    const run = registerProbe();

    const result = await runRegisteredDataMigrations(db.asDb());

    expect(result.ran).toEqual([]);
    expect(result.skipped).toEqual(['gate-migration']);
    expect(run).not.toHaveBeenCalled();
    expect(db.collection('data_migrations').docs).toHaveLength(0);
  });

  it('runs the migration and writes the ledger when unset or 0', async () => {
    for (const value of [undefined, '0']) {
      clearRegisteredDataMigrations();
      if (value === undefined) delete process.env.KATRA_DISABLE_DATA_MIGRATIONS;
      else process.env.KATRA_DISABLE_DATA_MIGRATIONS = value;

      const db = new FakeDb();
      const run = registerProbe();

      const result = await runRegisteredDataMigrations(db.asDb());

      expect(result.ran, `KATRA_DISABLE_DATA_MIGRATIONS=${String(value)}`).toEqual(['gate-migration']);
      expect(result.skipped).toEqual([]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(db.collection('data_migrations').docs).toHaveLength(1);
      expect(db.collection('data_migrations').docs[0]._id).toBe('gate-migration');
    }
  });
});

// ── 8. Decay-maintenance gate ───────────────────────────────────────
describe('decay-maintenance gate (KATRA_DISABLE_DECAY_MAINTENANCE)', () => {
  it('creates no interval when disabled and an interval when enabled', () => {
    const service = MemoryDecayService.get_instance();
    const runSpy = vi.spyOn(service, 'runScheduledMaintenance').mockResolvedValue(null);
    vi.useFakeTimers();
    try {
      process.env.KATRA_DISABLE_DECAY_MAINTENANCE = '1';
      service.startDecayMaintenance(1000);
      expect(vi.getTimerCount()).toBe(0);
      expect(runSpy).not.toHaveBeenCalled();

      process.env.KATRA_DISABLE_DECAY_MAINTENANCE = 'true';
      service.startDecayMaintenance(1000);
      expect(vi.getTimerCount()).toBe(0);
      expect(runSpy).not.toHaveBeenCalled();

      delete process.env.KATRA_DISABLE_DECAY_MAINTENANCE;
      service.startDecayMaintenance(1000);
      expect(vi.getTimerCount()).toBe(1);
      expect(runSpy).toHaveBeenCalledTimes(1);

      service.stopDecayMaintenance();
      expect(vi.getTimerCount()).toBe(0);

      process.env.KATRA_DISABLE_DECAY_MAINTENANCE = '0';
      service.startDecayMaintenance(1000);
      expect(vi.getTimerCount()).toBe(1);
      expect(runSpy).toHaveBeenCalledTimes(2);
    } finally {
      service.stopDecayMaintenance();
      vi.useRealTimers();
      runSpy.mockRestore();
    }
  });
});

// ── 9. Background-processor gate (source assertion) ─────────────────
describe('background-processor gate (KATRA_DISABLE_BACKGROUND_PROCESSOR)', () => {
  it("background-processor loop is enabled only when the env var is not 'true'", () => {
    const loopBlock = /name:\s*'background-processor',[\s\S]*?enabled:\s*\(\)\s*=>\s*process\.env\.KATRA_DISABLE_BACKGROUND_PROCESSOR !== 'true'/;
    expect(runtimeSource).toMatch(loopBlock);
    expect(runtimeSource).toContain("name: 'background-processor'");
  });
});

// ── 10. Debug-endpoints gate (module-load flag) ─────────────────────
describe('debug-endpoints gate (KATRA_ENABLE_DEBUG_ENDPOINTS, module-load)', () => {
  const AUTH_KEY = 'katra-debug-gate-matrix-test-key';
  const DISABLED_ERROR =
    'Debug endpoints are disabled. Set KATRA_ENABLE_DEBUG_ENDPOINTS=true to enable.';

  async function importFreshDebugRoute(db: FakeDb) {
    vi.resetModules();
    vi.doMock('../../src/database/connection.js', () => ({
      get_database: () => db.asDb(),
      is_database_connected: () => true,
      connect_to_mongodb: async () => null,
      close_connection: async () => {},
    }));
    vi.doMock('../../src/database/redis-connection.js', () => ({
      get_redis_client: async () => null,
      is_redis_healthy: () => false,
    }));

    const { Hono } = await import('hono');
    const keyManager = await import('../../src/kernel/auth/api-key-manager.js');
    keyManager.clearClientKeyIdentities();
    keyManager.registerClientKeyIdentity(keyManager.hashApiKey(AUTH_KEY), 'debug-gate-operator');
    // The debug endpoints require a trusted caller; present AUTH_KEY as the
    // admin key (and an MCP key so ensureApiKeys() initialises from env).
    process.env.KATRA_API_KEY = AUTH_KEY;
    process.env.MCP_API_KEY = `${AUTH_KEY}-mcp`;
    await keyManager.ensureApiKeys();

    const { create_memory_routes } = await import('../../src/routes/memory-routes.js');
    const app = new Hono();
    app.route('/api/v1/memory', create_memory_routes());
    return app;
  }

  function cleanupFreshModules() {
    vi.doUnmock('../../src/database/connection.js');
    vi.doUnmock('../../src/database/redis-connection.js');
    vi.resetModules();
  }

  async function requestDebugCounts(app: any) {
    const { runWithCaller } = await import('../../src/kernel/auth/caller-identity.js');
    return runWithCaller(
      { user_id: 'debug-gate-operator', trusted: true, resolved: true },
      () => app.request('http://localhost/api/v1/memory/debug/counts', {
        headers: { Authorization: `Bearer ${AUTH_KEY}` },
      }),
    );
  }

  it('returns 403 with the disabled body when the flag is unset at module load', async () => {
    const db = new FakeDb();
    try {
      const app = await importFreshDebugRoute(db);
      const res = await requestDebugCounts(app);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ success: false, error: DISABLED_ERROR });
    } finally {
      cleanupFreshModules();
    }
  });

  it("no longer returns the 403 disabled body when KATRA_ENABLE_DEBUG_ENDPOINTS='true' at module load", async () => {
    process.env.KATRA_ENABLE_DEBUG_ENDPOINTS = 'true';
    const db = new FakeDb();
    try {
      const app = await importFreshDebugRoute(db);
      const res = await requestDebugCounts(app);
      const body = await res.json();

      expect(res.status).not.toBe(403);
      expect(body.error).not.toBe(DISABLED_ERROR);
      expect(body.success).toBe(true);
    } finally {
      cleanupFreshModules();
    }
  });
});

// ── 11. Identity default references ────────────────────────────────
describe('identity defaults (kernel/config/defaults)', () => {
  it('reflect KATRA_USER_ID at import time and the fixed shared id', () => {
    expect(DEFAULT_USER_ID).toBe(IMPORT_TIME_KATRA_USER_ID || 'katra');
    expect(DEFAULT_SHARED_ID).toBe('my-team');
  });

  it('DEFAULT_USER_ID is fixed at import and does not follow later env changes', () => {
    process.env.KATRA_USER_ID = 'someone-else';
    expect(DEFAULT_USER_ID).toBe(IMPORT_TIME_KATRA_USER_ID || 'katra');
  });
});
