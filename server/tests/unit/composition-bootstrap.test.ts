/**
 * Unit tests: composition root bootstrap + runtime + mission-cognition index
 * provider registration (F1.6).
 *
 * All live services are replaced with fakes: MongoDB connect simulates the
 * kernel migration run (invoking the registered index providers, exactly as
 * `connect_to_mongodb` → `runDatabaseMigrations` does) so the tests can prove
 * provider registration happens BEFORE connect and runs exactly once.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  connectCalls: 0,
  migrationRuns: 0,
  providerRegisteredAtConnect: false,
  connected: true,
  fakeDb: { marker: 'fake-db' } as any,
  connectImpl: null as null | (() => Promise<unknown>),
  ensureMissionCognitionIndexes: vi.fn(),
  ensureApiKeys: vi.fn(),
  ensureClientKeys: vi.fn(),
  logGeneratedKeys: vi.fn(),
  getAgentIdentityName: vi.fn(),
  ensureMemoryScopePrivateVisibleIds: vi.fn(),
  getLLMConfig: vi.fn(),
  applyConfig: vi.fn(),
  isServiceAvailable: vi.fn(),
  encode: vi.fn(),
  getRedis: vi.fn(),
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
  tryAcquireLease: vi.fn(),
  renewLease: vi.fn(),
  releaseLease: vi.fn(),
}));

vi.mock('../../src/kernel/scheduler/leader-lease.js', () => ({
  tryAcquireLease: state.tryAcquireLease,
  renewLease: state.renewLease,
  releaseLease: state.releaseLease,
  DEFAULT_LEASE_TTL_SECONDS: 600,
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  connect_to_mongodb: async () => {
    state.connectCalls += 1;
    if (state.connectImpl) return state.connectImpl();
    return state.fakeDb;
  },
  is_database_connected: () => state.connected,
  get_database: () => state.fakeDb,
  close_connection: state.closeConnection,
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: state.getRedis,
  close_redis_connection: state.closeRedis,
  is_redis_healthy: async () => false,
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

vi.mock('../../src/kernel/auth/api-key-manager.js', () => ({
  ensureApiKeys: state.ensureApiKeys,
  ensureClientKeys: state.ensureClientKeys,
  logGeneratedKeys: state.logGeneratedKeys,
  validateMcpKey: () => false,
  isMcpAuthConfigured: () => false,
  validateKatraKey: () => false,
  isKatraAuthConfigured: () => false,
  resolveCallerIdentity: async () => null,
  extractPresentedKey: () => undefined,
  hashApiKey: () => 'hash',
  clearClientKeyIdentities: () => {},
}));

vi.mock('../../src/services/mission-cognition/collections.js', () => ({
  ensureMissionCognitionIndexes: state.ensureMissionCognitionIndexes,
  COLLECTIONS: {},
  EVENT_TTL_SECONDS: 1,
  BATON_TTL_SECONDS: 1,
  MISSION_STATE_VERSION_KEEP: 30,
}));

vi.mock('../../src/services/infrastructure/agent-identity.js', () => ({
  getAgentIdentityName: state.getAgentIdentityName,
  getAgentIdentity: async () => ({ name: 'Test Identity' }),
}));

vi.mock('../../src/services/memory/write-scope-policy.js', () => ({
  ensureMemoryScopePrivateVisibleIds: state.ensureMemoryScopePrivateVisibleIds,
  resolveWriteScope: () => ({ user_id: 'katra', shared_id: null }),
  stripSharedId: () => {},
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    isServiceAvailable: state.isServiceAvailable,
    apply_config: state.applyConfig,
  },
  get_llm_config_from_db: state.getLLMConfig,
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    encode: state.encode,
    isReady: true,
  },
}));

vi.mock('../../src/services/processing/background-processor.js', () => ({
  BackgroundProcessor: { get_instance: () => ({ start: state.bgStart, stop: state.bgStop }) },
}));

vi.mock('../../src/services/processing/sleep-consolidation-service.js', () => ({
  SleepConsolidationService: { get_instance: () => ({ schedule: state.sleepSchedule, stop: state.sleepStop }) },
}));

vi.mock('../../src/services/processing/autonomous-executive.js', () => ({
  AutonomousExecutive: { get_instance: () => ({ start: state.execStart, stop: state.execStop }) },
}));

vi.mock('../../src/services/processing/self-model-service.js', () => ({
  SelfModelService: { get_instance: () => ({ flushProceduralPatterns: state.flushProcedural }) },
}));

vi.mock('../../src/services/memory/memory-decay-service.js', () => ({
  MemoryDecayService: {
    get_instance: () => ({
      startDecayMaintenance: state.decayStart,
      stopDecayMaintenance: state.decayStop,
    }),
  },
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: { get_instance: () => ({ restoreFromDB: state.restoreFromDB }) },
}));

import {
  clearRegisteredIndexProviders,
  listRegisteredIndexProviders,
  runRegisteredIndexProviders,
} from '../../src/kernel/bootstrap/index-bootstrap.js';
import {
  bootstrapKernel,
  resetBootstrapStateForTests,
} from '../../src/composition/bootstrap.js';
import { startRuntime } from '../../src/composition/runtime.js';
import {
  isMissionCognitionIndexProviderRegistered,
  registerMissionCognitionIndexProvider,
} from '../../src/services/mission-cognition/index-registration.js';
import {
  clearRegisteredLoops,
  getLoopStatus,
} from '../../src/kernel/scheduler/registry.js';

const ENV_KEYS = [
  'COGNITIVE_CONTROL_ENABLED',
  'KATRA_DISABLE_SCHEDULERS',
  'KATRA_DISABLE_LEADER_LEASE',
  'KATRA_SCHEDULER_LEASE_KEY',
  'KATRA_SCHEDULER_LEASE_TTL_SECONDS',
  'KATRA_DISABLE_BACKGROUND_PROCESSOR',
  'KATRA_DISABLE_SLEEP_CONSOLIDATION',
  'KATRA_DISABLE_AUTONOMOUS_EXECUTIVE',
  'KATRA_DISABLE_DECAY_MAINTENANCE',
  'MCP_API_KEY',
  'ADMIN_API_KEY',
  'KATRA_API_KEY',
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  resetBootstrapStateForTests();
  clearRegisteredIndexProviders();
  clearRegisteredLoops();
  vi.clearAllMocks();

  state.connectCalls = 0;
  state.migrationRuns = 0;
  state.providerRegisteredAtConnect = false;
  state.connected = true;
  state.fakeDb = { marker: 'fake-db' };

  // Simulate connect_to_mongodb's migration run: runDatabaseMigrations
  // invokes every registered index provider with the connected db.
  state.connectImpl = async () => {
    state.providerRegisteredAtConnect = listRegisteredIndexProviders().includes('mission-cognition');
    state.migrationRuns += 1;
    await runRegisteredIndexProviders(state.fakeDb);
    return state.fakeDb;
  };

  state.ensureMissionCognitionIndexes.mockResolvedValue(undefined);
  state.ensureApiKeys.mockResolvedValue({
    mcpApiKey: 'test-mcp-key',
    katraApiKey: 'test-katra-key',
    generated: false,
  });
  state.ensureClientKeys.mockResolvedValue(undefined);
  state.logGeneratedKeys.mockImplementation(() => {});
  state.getAgentIdentityName.mockResolvedValue('Test Identity');
  state.ensureMemoryScopePrivateVisibleIds.mockResolvedValue(undefined);
  state.getLLMConfig.mockResolvedValue(null);
  state.applyConfig.mockReturnValue(true);
  state.isServiceAvailable.mockReturnValue(false);
  state.encode.mockResolvedValue([0.1, 0.2]);
  state.getRedis.mockResolvedValue(null);
  state.closeRedis.mockResolvedValue(undefined);
  state.closeConnection.mockResolvedValue(undefined);
  state.flushProcedural.mockResolvedValue({ patterns_written: 0, errors: [] });
  state.restoreFromDB.mockResolvedValue(undefined);
  state.tryAcquireLease.mockResolvedValue({ acquired: true, token: 'test-token' });
  state.renewLease.mockResolvedValue(true);
  state.releaseLease.mockResolvedValue(true);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetBootstrapStateForTests();
  clearRegisteredIndexProviders();
  clearRegisteredLoops();
});

describe('bootstrapKernel idempotence', () => {
  it('connects once, runs migrations once, and registers/runs the provider once across repeated calls', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'write';

    const first = await bootstrapKernel();
    const second = await bootstrapKernel({ mongoRetries: 5 });

    expect(second).toBe(first);
    expect(state.connectCalls).toBe(1);
    expect(state.migrationRuns).toBe(1);
    expect(first.mongoConnected).toBe(true);
    expect(first.identityName).toBe('Test Identity');
    expect(first.embeddingsReady).toBe(true);
    expect(first.missionCognitionIndexProviderRegistered).toBe(true);

    // The provider was registered BEFORE connect, so the migration run inside
    // connect invoked it once with the connected db.
    expect(state.providerRegisteredAtConnect).toBe(true);
    expect(listRegisteredIndexProviders()).toEqual(['mission-cognition']);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledTimes(1);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledWith(state.fakeDb);
  });

  it('shares one in-flight boot when called concurrently', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'write';

    const [a, b] = await Promise.all([bootstrapKernel(), bootstrapKernel()]);

    expect(a).toBe(b);
    expect(state.connectCalls).toBe(1);
    expect(state.migrationRuns).toBe(1);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledTimes(1);
  });
});

describe('mission-cognition index provider', () => {
  it('is not registered and never runs when COGNITIVE_CONTROL_ENABLED is off', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';
    const result = await bootstrapKernel();

    expect(result.missionCognitionIndexProviderRegistered).toBe(false);
    expect(isMissionCognitionIndexProviderRegistered()).toBe(false);
    expect(listRegisteredIndexProviders()).toEqual([]);
    expect(state.ensureMissionCognitionIndexes).not.toHaveBeenCalled();
    expect(registerMissionCognitionIndexProvider()).toBe(false);
    expect(isMissionCognitionIndexProviderRegistered()).toBe(false);
  });

  it('is registered and invoked with the db when COGNITIVE_CONTROL_ENABLED=write', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'write';

    const result = await bootstrapKernel();

    expect(result.missionCognitionIndexProviderRegistered).toBe(true);
    expect(isMissionCognitionIndexProviderRegistered()).toBe(true);
    expect(listRegisteredIndexProviders()).toEqual(['mission-cognition']);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledTimes(1);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledWith(state.fakeDb);

    // Re-registering dedupes by name instead of adding another provider entry.
    expect(registerMissionCognitionIndexProvider()).toBe(true);
    expect(listRegisteredIndexProviders()).toEqual(['mission-cognition']);
  });

  it('registers in read mode and invokes the provider with the db', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'read';

    const result = await bootstrapKernel();

    expect(result.missionCognitionIndexProviderRegistered).toBe(true);
    expect(isMissionCognitionIndexProviderRegistered()).toBe(true);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledTimes(1);
    expect(state.ensureMissionCognitionIndexes).toHaveBeenCalledWith(state.fakeDb);
  });
});

describe('startRuntime lifecycle', () => {
  it('starts loops through the registry and shutdown stops them and closes Redis + Mongo (idempotent)', async () => {
    process.env.COGNITIVE_CONTROL_ENABLED = 'off';

    const runtime = await startRuntime();

    expect(typeof runtime).toBe('function');
    expect(typeof runtime.shutdown).toBe('function');
    expect(runtime.bootstrap.mongoConnected).toBe(true);

    expect(state.restoreFromDB).toHaveBeenCalledTimes(1);
    expect(state.bgStart).toHaveBeenCalledWith(30000);
    expect(state.sleepSchedule).toHaveBeenCalledTimes(1);
    expect(state.execStart).toHaveBeenCalledTimes(1);
    expect(state.decayStart).toHaveBeenCalledTimes(1);
    expect(runtime.loopStatus).toEqual({
      'background-processor': true,
      'sleep-consolidation': true,
      'autonomous-executive': true,
      'memory-maintenance': true,
    });
    expect(getLoopStatus()).toEqual(runtime.loopStatus);
    expect(state.tryAcquireLease).toHaveBeenCalledWith('katra:scheduler:leader', 600);
    expect(runtime.leaderLease).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: true,
      reason: 'acquired',
    });

    await runtime.shutdown();

    expect(state.releaseLease).toHaveBeenCalledWith('katra:scheduler:leader', 'test-token');
    expect(state.bgStop).toHaveBeenCalledTimes(1);
    expect(state.sleepStop).toHaveBeenCalledTimes(1);
    expect(state.execStop).toHaveBeenCalledTimes(1);
    expect(state.decayStop).toHaveBeenCalledTimes(1);
    expect(state.flushProcedural).toHaveBeenCalledTimes(1);
    expect(state.closeRedis).toHaveBeenCalledTimes(1);
    expect(state.closeConnection).toHaveBeenCalledTimes(1);

    // Shutdown is idempotent whether called via the handle property or the
    // callable handle itself.
    await runtime();
    await runtime.shutdown();
    expect(state.bgStop).toHaveBeenCalledTimes(1);
    expect(state.sleepStop).toHaveBeenCalledTimes(1);
    expect(state.execStop).toHaveBeenCalledTimes(1);
    expect(state.decayStop).toHaveBeenCalledTimes(1);
    expect(state.flushProcedural).toHaveBeenCalledTimes(1);
    expect(state.closeRedis).toHaveBeenCalledTimes(1);
    expect(state.closeConnection).toHaveBeenCalledTimes(1);
  });
});
