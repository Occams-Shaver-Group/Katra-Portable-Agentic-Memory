/**
 * Unit tests — F7.3: decay maintenance as its own `memory-maintenance`
 * scheduler loop.
 *
 * Covers:
 *  - registered and started by default, stopped on shutdown;
 *  - disabled via KATRA_DISABLE_DECAY_MAINTENANCE=1|true while the other loops
 *    still start;
 *  - KATRA_DISABLE_SCHEDULERS='1' stops every loop, including decay;
 *  - BackgroundProcessor no longer references MemoryDecayService, and the
 *    composition root registers the loop with both start/stop hooks;
 *  - registerDefaultLoops() registers the loop before start.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const mocks = vi.hoisted(() => ({
  bootstrapKernel: vi.fn(),
  tryAcquireLease: vi.fn(),
  renewLease: vi.fn(),
  releaseLease: vi.fn(),
  closeRedis: vi.fn(),
  closeConnection: vi.fn(),
  bgStart: vi.fn(),
  bgStop: vi.fn(),
  sleepSchedule: vi.fn(),
  sleepStop: vi.fn(),
  execStart: vi.fn(),
  execStop: vi.fn(),
  decayStart: vi.fn(),
  decayStop: vi.fn(),
  flushProcedural: vi.fn(),
  restoreFromDB: vi.fn(),
}));

vi.mock('../../src/composition/bootstrap.js', () => ({
  bootstrapKernel: mocks.bootstrapKernel,
}));

vi.mock('../../src/services/processing/background-processor.js', () => ({
  BackgroundProcessor: {
    get_instance: () => ({ start: mocks.bgStart, stop: mocks.bgStop }),
  },
}));

vi.mock('../../src/services/processing/sleep-consolidation-service.js', () => ({
  SleepConsolidationService: {
    get_instance: () => ({ schedule: mocks.sleepSchedule, stop: mocks.sleepStop }),
  },
}));

vi.mock('../../src/services/processing/autonomous-executive.js', () => ({
  AutonomousExecutive: {
    get_instance: () => ({ start: mocks.execStart, stop: mocks.execStop }),
  },
}));

vi.mock('../../src/services/processing/self-model-service.js', () => ({
  SelfModelService: {
    get_instance: () => ({ flushProceduralPatterns: mocks.flushProcedural }),
  },
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: {
    get_instance: () => ({ restoreFromDB: mocks.restoreFromDB }),
  },
}));

vi.mock('../../src/services/memory/memory-decay-service.js', () => ({
  MemoryDecayService: {
    get_instance: () => ({
      startDecayMaintenance: mocks.decayStart,
      stopDecayMaintenance: mocks.decayStop,
    }),
  },
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  close_redis_connection: mocks.closeRedis,
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  close_connection: mocks.closeConnection,
  is_database_connected: () => true,
  get_database: () => null,
  connect_to_mongodb: async () => null,
}));

vi.mock('../../src/kernel/scheduler/leader-lease.js', () => ({
  tryAcquireLease: mocks.tryAcquireLease,
  renewLease: mocks.renewLease,
  releaseLease: mocks.releaseLease,
  DEFAULT_LEASE_TTL_SECONDS: 600,
}));

import {
  registerDefaultLoops,
  startRuntime,
} from '../../src/composition/runtime.js';
import {
  clearRegisteredLoops,
  getLoopStatus,
} from '../../src/kernel/scheduler/registry.js';

const ENV_KEYS = [
  'KATRA_DISABLE_DECAY_MAINTENANCE',
  'KATRA_DISABLE_LEADER_LEASE',
  'KATRA_DISABLE_SCHEDULERS',
  'KATRA_DISABLE_BACKGROUND_PROCESSOR',
  'KATRA_DISABLE_SLEEP_CONSOLIDATION',
  'KATRA_DISABLE_AUTONOMOUS_EXECUTIVE',
  'COGNITIVE_CONTROL_ENABLED',
  'KATRA_SCHEDULER_LEASE_KEY',
  'KATRA_SCHEDULER_LEASE_TTL_SECONDS',
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  clearRegisteredLoops();
  vi.clearAllMocks();

  mocks.bootstrapKernel.mockResolvedValue({
    mongoConnected: true,
    identityName: 'Test Identity',
    embeddingsReady: true,
    missionCognitionIndexProviderRegistered: false,
  });
  mocks.tryAcquireLease.mockResolvedValue({ acquired: true, token: 'tok' });
  mocks.renewLease.mockResolvedValue(true);
  mocks.releaseLease.mockResolvedValue(true);
  mocks.closeRedis.mockResolvedValue(undefined);
  mocks.closeConnection.mockResolvedValue(undefined);
  mocks.flushProcedural.mockResolvedValue({ patterns_written: 0, errors: [] });
  mocks.restoreFromDB.mockResolvedValue(undefined);
});

afterEach(() => {
  clearRegisteredLoops();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

describe('memory-maintenance loop registration (F7.3)', () => {
  it('is registered and started by default alongside the other loops', async () => {
    const runtime = await startRuntime();

    expect(runtime.loopStatus).toEqual({
      'background-processor': true,
      'sleep-consolidation': true,
      'autonomous-executive': true,
      'memory-maintenance': true,
    });
    expect(mocks.decayStart).toHaveBeenCalledTimes(1);
    expect(mocks.bgStart).toHaveBeenCalledWith(30000);
    expect(mocks.sleepSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.execStart).toHaveBeenCalledTimes(1);

    await runtime.shutdown();
  });

  it('stops decay maintenance on shutdown', async () => {
    const runtime = await startRuntime();
    expect(mocks.decayStart).toHaveBeenCalledTimes(1);

    await runtime.shutdown();

    expect(mocks.decayStop).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()['memory-maintenance']).toBe(false);
  });

  it.each(['1', 'true'])(
    'is disabled via KATRA_DISABLE_DECAY_MAINTENANCE=%s while other loops still start',
    async (flag) => {
      process.env.KATRA_DISABLE_DECAY_MAINTENANCE = flag;

      const runtime = await startRuntime();

      expect(runtime.loopStatus).toEqual({
        'background-processor': true,
        'sleep-consolidation': true,
        'autonomous-executive': true,
        'memory-maintenance': false,
      });
      expect(mocks.decayStart).not.toHaveBeenCalled();
      expect(mocks.bgStart).toHaveBeenCalledWith(30000);
      expect(mocks.sleepSchedule).toHaveBeenCalledTimes(1);
      expect(mocks.execStart).toHaveBeenCalledTimes(1);

      await runtime.shutdown();
      expect(mocks.decayStop).not.toHaveBeenCalled();
    },
  );

  it('starts nothing when KATRA_DISABLE_SCHEDULERS is set', async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = '1';

    const runtime = await startRuntime();

    expect(runtime.loopStatus).toEqual({
      'background-processor': false,
      'sleep-consolidation': false,
      'autonomous-executive': false,
      'memory-maintenance': false,
    });
    expect(mocks.decayStart).not.toHaveBeenCalled();
    expect(mocks.bgStart).not.toHaveBeenCalled();
    expect(mocks.sleepSchedule).not.toHaveBeenCalled();
    expect(mocks.execStart).not.toHaveBeenCalled();
    expect(mocks.tryAcquireLease).not.toHaveBeenCalled();

    await runtime.shutdown();
  });

  it('BackgroundProcessor no longer owns decay; runtime registers memory-maintenance', () => {
    const bgSrc = readSource('services/processing/background-processor.ts');
    expect(bgSrc).not.toContain('MemoryDecayService');
    expect(bgSrc).not.toContain('startDecayMaintenance');
    expect(bgSrc).not.toContain('stopDecayMaintenance');

    const runtimeSrc = readSource('composition/runtime.ts');
    expect(runtimeSrc).toContain("name: 'memory-maintenance'");
    expect(runtimeSrc).toMatch(
      /name:\s*'memory-maintenance',[\s\S]*?enabled:\s*\(\)\s*=>\s*!isDisableFlagSet\('KATRA_DISABLE_DECAY_MAINTENANCE'\)/,
    );
    expect(runtimeSrc).toContain('MemoryDecayService.get_instance().startDecayMaintenance()');
    expect(runtimeSrc).toContain('MemoryDecayService.get_instance().stopDecayMaintenance()');
    expect(runtimeSrc).toMatch(
      /import\s+\{\s*MemoryDecayService\s*\}\s+from\s+'\.\.\/services\/memory\/memory-decay-service\.js'/,
    );
  });

  it('registerDefaultLoops registers memory-maintenance without starting it', () => {
    registerDefaultLoops();

    expect(getLoopStatus()).toEqual({
      'background-processor': false,
      'sleep-consolidation': false,
      'autonomous-executive': false,
      'memory-maintenance': false,
    });
    expect(getLoopStatus()).toHaveProperty('memory-maintenance', false);
    expect(Object.keys(getLoopStatus())).toEqual([
      'background-processor',
      'sleep-consolidation',
      'autonomous-executive',
      'memory-maintenance',
    ]);
    expect(mocks.decayStart).not.toHaveBeenCalled();
    expect(mocks.bgStart).not.toHaveBeenCalled();
  });
});
