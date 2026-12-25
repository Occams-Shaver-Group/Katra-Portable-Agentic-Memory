/**
 * Unit tests — F7.2 default scheduler leader lease + /health scheduler exposure.
 *
 * Covers:
 *  - `schedulerLeaderLeaseOptions()`: default key, custom key, positive TTL,
 *    invalid TTL fallback and the `KATRA_DISABLE_LEADER_LEASE` escape hatch;
 *  - `startRuntime()` default ON: acquires the leader lease (default key + 600 s
 *    TTL), starts the default loops, exposes `runtime.leaderLease`, and
 *    shutdown releases the lease and clears the renewal timer;
 *  - custom key / TTL and invalid TTL fallback through `startRuntime()`;
 *  - escape hatch: no lease acquire, loops start as before, status unconfigured;
 *  - fail-closed on Redis unavailable and held-elsewhere: no loop starts and the
 *    leader status reports the reason;
 *  - `getHealthReport()` exposes `scheduler: { loops, leader }` matching the
 *    live kernel registry state.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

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
  getIntegrityReport: vi.fn(),
  getConnectorHealthSummary: vi.fn(),
  isDatabaseConnected: vi.fn(),
  isRedisHealthy: vi.fn(),
  llmGetServiceStatus: vi.fn(),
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

vi.mock('../../src/kernel/observability/health-service.js', () => ({
  is_database_connected: mocks.isDatabaseConnected,
  is_redis_healthy: mocks.isRedisHealthy,
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    getServiceStatus: mocks.llmGetServiceStatus,
  },
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    isReady: true,
  },
}));

vi.mock('../../src/services/infrastructure/memory-integrity.js', () => ({
  MemoryIntegrityService: {
    get_instance: () => ({ getIntegrityReport: mocks.getIntegrityReport }),
  },
}));

vi.mock('../../src/services/integration/connector-registry.js', () => ({
  getConnectorHealthSummary: mocks.getConnectorHealthSummary,
}));

import {
  SCHEDULER_LEADER_LEASE_KEY,
  schedulerLeaderLeaseOptions,
  startRuntime,
} from '../../src/composition/runtime.js';
import {
  clearRegisteredLoops,
  getLeaderLeaseStatus,
  getLoopStatus,
} from '../../src/kernel/scheduler/registry.js';
import { getHealthReport } from '../../src/services/orchestration/health-routes-service.js';

const ENV_KEYS = [
  'KATRA_DISABLE_LEADER_LEASE',
  'KATRA_SCHEDULER_LEASE_KEY',
  'KATRA_SCHEDULER_LEASE_TTL_SECONDS',
  'KATRA_DISABLE_SCHEDULERS',
  'KATRA_DISABLE_BACKGROUND_PROCESSOR',
  'KATRA_DISABLE_SLEEP_CONSOLIDATION',
  'KATRA_DISABLE_AUTONOMOUS_EXECUTIVE',
  'KATRA_DISABLE_DECAY_MAINTENANCE',
  'COGNITIVE_CONTROL_ENABLED',
];

const ALL_LOOPS_RUNNING = {
  'background-processor': true,
  'sleep-consolidation': true,
  'autonomous-executive': true,
  'memory-maintenance': true,
};

const ALL_LOOPS_STOPPED = {
  'background-processor': false,
  'sleep-consolidation': false,
  'autonomous-executive': false,
  'memory-maintenance': false,
};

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
  mocks.getIntegrityReport.mockResolvedValue({ total_memories: 0, orphaned: 0 });
  mocks.getConnectorHealthSummary.mockResolvedValue({
    total: 0,
    healthy: 0,
    disabled: 0,
    unhealthy: 0,
  });
  mocks.isDatabaseConnected.mockReturnValue(true);
  mocks.isRedisHealthy.mockResolvedValue(true);
  mocks.llmGetServiceStatus.mockReturnValue({
    available: true,
    provider: 'moonshot',
    model: 'kimi-k2',
    providers: ['moonshot'],
  });
});

afterEach(() => {
  clearRegisteredLoops();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  vi.restoreAllMocks();
});

describe('schedulerLeaderLeaseOptions', () => {
  it('defaults to the scheduler leader key with no explicit TTL', () => {
    expect(SCHEDULER_LEADER_LEASE_KEY).toBe('katra:scheduler:leader');
    const options = schedulerLeaderLeaseOptions();

    expect(options).toEqual({ key: 'katra:scheduler:leader' });
    expect('ttlSeconds' in options!).toBe(false);
  });

  it('uses a trimmed custom key and a positive integer TTL', () => {
    process.env.KATRA_SCHEDULER_LEASE_KEY = '  custom:leader  ';
    process.env.KATRA_SCHEDULER_LEASE_TTL_SECONDS = ' 42 ';

    expect(schedulerLeaderLeaseOptions()).toEqual({
      key: 'custom:leader',
      ttlSeconds: 42,
    });
  });

  it('falls back to the default key when the env key is blank', () => {
    process.env.KATRA_SCHEDULER_LEASE_KEY = '   ';

    expect(schedulerLeaderLeaseOptions()).toEqual({ key: 'katra:scheduler:leader' });
  });

  it.each(['bogus', '0', '-5', '42.5', '42abc', ''])(
    'ignores invalid TTL %j and omits ttlSeconds',
    (value) => {
      process.env.KATRA_SCHEDULER_LEASE_TTL_SECONDS = value;

      const options = schedulerLeaderLeaseOptions();

      expect(options).toEqual({ key: 'katra:scheduler:leader' });
      expect('ttlSeconds' in options!).toBe(false);
    },
  );

  it.each(['1', 'true', ' TRUE ', 'True'])(
    'returns undefined when KATRA_DISABLE_LEADER_LEASE=%j',
    (value) => {
      process.env.KATRA_DISABLE_LEADER_LEASE = value;

      expect(schedulerLeaderLeaseOptions()).toBeUndefined();
    },
  );

  it('keeps the lease enabled for non-true disable values', () => {
    process.env.KATRA_DISABLE_LEADER_LEASE = '0';

    expect(schedulerLeaderLeaseOptions()).toEqual({ key: 'katra:scheduler:leader' });
  });
});

describe('startRuntime default leader lease (F7.2)', () => {
  it('acquires the default lease, starts loops, exposes leaderLease, and releases on shutdown', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const runtime = await startRuntime();

    expect(mocks.tryAcquireLease).toHaveBeenCalledTimes(1);
    expect(mocks.tryAcquireLease).toHaveBeenCalledWith('katra:scheduler:leader', 600);
    expect(runtime.loopStatus).toEqual(ALL_LOOPS_RUNNING);
    expect(runtime.leaderLease).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: true,
      reason: 'acquired',
    });
    expect(getLoopStatus()).toEqual(ALL_LOOPS_RUNNING);
    expect(mocks.bgStart).toHaveBeenCalledWith(30000);
    expect(mocks.sleepSchedule).toHaveBeenCalledTimes(1);
    expect(mocks.execStart).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    const renewalTimer = setIntervalSpy.mock.results[0].value;

    await runtime.shutdown();

    expect(mocks.releaseLease).toHaveBeenCalledTimes(1);
    expect(mocks.releaseLease).toHaveBeenCalledWith('katra:scheduler:leader', 'tok');
    expect(clearIntervalSpy).toHaveBeenCalledWith(renewalTimer);
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: false,
      reason: 'released',
    });
    expect(getLoopStatus()).toEqual(ALL_LOOPS_STOPPED);
  });

  it('uses KATRA_SCHEDULER_LEASE_KEY and KATRA_SCHEDULER_LEASE_TTL_SECONDS when set', async () => {
    process.env.KATRA_SCHEDULER_LEASE_KEY = 'custom:leader';
    process.env.KATRA_SCHEDULER_LEASE_TTL_SECONDS = '42';

    const runtime = await startRuntime();

    expect(mocks.tryAcquireLease).toHaveBeenCalledWith('custom:leader', 42);
    expect(runtime.leaderLease).toEqual({
      configured: true,
      key: 'custom:leader',
      held: true,
      reason: 'acquired',
    });
    expect(runtime.loopStatus).toEqual(ALL_LOOPS_RUNNING);

    await runtime.shutdown();
    expect(mocks.releaseLease).toHaveBeenCalledWith('custom:leader', 'tok');
  });

  it.each(['bogus', '0', '-5'])(
    'falls back to the default 600 s TTL for invalid %j',
    async (value) => {
      process.env.KATRA_SCHEDULER_LEASE_TTL_SECONDS = value;

      const runtime = await startRuntime();

      expect(mocks.tryAcquireLease).toHaveBeenCalledWith('katra:scheduler:leader', 600);
      expect(runtime.leaderLease.held).toBe(true);

      await runtime.shutdown();
    },
  );

  it.each(['1', 'true'])(
    'escape hatch KATRA_DISABLE_LEADER_LEASE=%s starts loops without a lease',
    async (flag) => {
      process.env.KATRA_DISABLE_LEADER_LEASE = flag;

      const runtime = await startRuntime();

      expect(mocks.tryAcquireLease).not.toHaveBeenCalled();
      expect(mocks.renewLease).not.toHaveBeenCalled();
      expect(runtime.loopStatus).toEqual(ALL_LOOPS_RUNNING);
      expect(runtime.leaderLease).toEqual({
        configured: false,
        key: null,
        held: false,
        reason: null,
      });

      await runtime.shutdown();
      expect(mocks.releaseLease).not.toHaveBeenCalled();
    },
  );

  it('fails closed when Redis is unavailable: resolves with no loops started', async () => {
    mocks.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'unavailable' });

    const runtime = await startRuntime();

    expect(runtime.loopStatus).toEqual(ALL_LOOPS_STOPPED);
    expect(runtime.leaderLease).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: false,
      reason: 'unavailable',
    });
    expect(mocks.bgStart).not.toHaveBeenCalled();
    expect(mocks.sleepSchedule).not.toHaveBeenCalled();
    expect(mocks.execStart).not.toHaveBeenCalled();

    await runtime.shutdown();
    expect(mocks.releaseLease).not.toHaveBeenCalled();
  });

  it('starts no loops when the lease is held elsewhere', async () => {
    mocks.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'held' });

    const runtime = await startRuntime();

    expect(runtime.loopStatus).toEqual(ALL_LOOPS_STOPPED);
    expect(runtime.leaderLease).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: false,
      reason: 'held',
    });
    expect(mocks.bgStart).not.toHaveBeenCalled();
    expect(mocks.sleepSchedule).not.toHaveBeenCalled();
    expect(mocks.execStart).not.toHaveBeenCalled();

    await runtime.shutdown();
    expect(mocks.releaseLease).not.toHaveBeenCalled();
  });

  it('getHealthReport exposes live scheduler loops and leader lease state', async () => {
    const runtime = await startRuntime();

    const result = await getHealthReport();

    expect(result.status).toBe(200);
    expect(result.body.status).toBe('ok');
    expect(result.body.scheduler).toEqual({
      loops: getLoopStatus(),
      leader: getLeaderLeaseStatus(),
    });
    expect(result.body.scheduler).toEqual({
      loops: ALL_LOOPS_RUNNING,
      leader: {
        configured: true,
        key: 'katra:scheduler:leader',
        held: true,
        reason: 'acquired',
      },
    });
    expect(typeof result.body.scheduler.loops).toBe('object');
    expect(Object.keys(result.body.scheduler.leader).sort()).toEqual([
      'configured',
      'held',
      'key',
      'reason',
    ]);

    await runtime.shutdown();

    const afterShutdown = await getHealthReport();
    expect(afterShutdown.body.status).toBe('ok');
    expect(afterShutdown.body.scheduler.loops).toEqual(ALL_LOOPS_STOPPED);
    expect(afterShutdown.body.scheduler.leader).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: false,
      reason: 'released',
    });
  });
});
