/**
 * Unit tests: Kernel auth, tenant and observability (F1.3)
 *
 * Verifies the legacy import paths are thin shims over the dependency-free
 * kernel modules (single module instance, identical exports), the basic
 * behaviour of the moved code, and that getCaller() still resolves the safe
 * default through the kernel after the moves.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createHash } from 'node:crypto';

import * as legacyApiKeyManager from '../../src/utils/api-key-manager.js';
import * as kernelApiKeyManager from '../../src/kernel/auth/api-key-manager.js';
import * as legacyAgentIdentity from '../../src/services/infrastructure/agent-identity.js';
import * as kernelAgentIdentity from '../../src/kernel/auth/agent-identity.js';
import * as kernelTenantService from '../../src/kernel/tenant/tenant-service.js';
import * as legacyPerformanceMonitoring from '../../src/middleware/performance-monitoring.js';
import * as kernelPerformanceMonitoring from '../../src/kernel/observability/performance-monitoring.js';
import * as legacyDatabaseOptimization from '../../src/services/infrastructure/database-optimization-service.js';
import * as kernelDatabaseOptimization from '../../src/kernel/observability/database-optimization-service.js';
import * as legacyCallerIdentity from '../../src/utils/caller-identity.js';
import * as kernelCallerIdentity from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

function expectSameRuntimeExports(
  legacy: Record<string, unknown>,
  kernel: Record<string, unknown>,
): void {
  expect(Object.keys(legacy).sort()).toEqual(Object.keys(kernel).sort());
  for (const name of Object.keys(kernel)) {
    expect(legacy[name], `export ${name}`).toBe(kernel[name]);
  }
}

describe('api-key-manager kernel move', () => {
  it('utils/api-key-manager shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyApiKeyManager, kernelApiKeyManager);
  });

  it('hashApiKey is deterministic, 64-char sha256 hex and differs by input', () => {
    const hash = kernelApiKeyManager.hashApiKey('katra-kernel-test-key');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(kernelApiKeyManager.hashApiKey('katra-kernel-test-key'));
    expect(hash).toBe(
      createHash('sha256').update('katra-kernel-test-key', 'utf8').digest('hex'),
    );
    expect(hash).not.toBe(kernelApiKeyManager.hashApiKey('katra-kernel-test-key-2'));

    // Identical through the legacy shim.
    expect(legacyApiKeyManager.hashApiKey('katra-kernel-test-key')).toBe(hash);
  });

  it('validators fail closed for unknown tokens', () => {
    expect(kernelApiKeyManager.validateMcpKey('not-a-configured-key')).toBe(false);
    expect(kernelApiKeyManager.validateKatraKey('not-a-configured-key')).toBe(false);
    expect(kernelApiKeyManager.validateMcpKey('')).toBe(false);
    expect(kernelApiKeyManager.validateKatraKey('')).toBe(false);
  });
});

describe('agent-identity kernel move', () => {
  afterEach(() => {
    delete process.env.AGENT_IDENTITY_NAME;
  });

  it('services/infrastructure/agent-identity shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyAgentIdentity, kernelAgentIdentity);
  });

  it('resolves the same fallback identity through both facades', async () => {
    process.env.AGENT_IDENTITY_NAME = 'Kernel Test Memory';
    const viaKernel = await kernelAgentIdentity.getAgentIdentity();
    const viaLegacy = await legacyAgentIdentity.getAgentIdentity();
    expect(viaKernel.name).toBe('Kernel Test Memory');
    expect(viaKernel.chosen_by).toBe('environment (AGENT_IDENTITY_NAME)');
    expect(viaLegacy).toEqual(viaKernel);
    expect(kernelAgentIdentity.agentIdentityKey('agent-a')).toBe('agent_identity:agent-a');
  });
});

describe('tenant-service kernel move', () => {
  it('tenant-service is the single kernel module instance with the tenant API', async () => {
    const reimported = await import('../../src/kernel/tenant/tenant-service.js');
    expect(reimported).toBe(kernelTenantService);
    expect(typeof kernelTenantService.resolveTenant).toBe('function');
    for (const name of [
      'initTenantSystem',
      'createTenant',
      'resolveTenant',
      'getTenant',
      'listTenants',
      'updateTenant',
      'regenerateApiKey',
      'deleteTenant',
    ]) {
      expect(typeof (kernelTenantService as Record<string, unknown>)[name], name).toBe('function');
    }
  });
});

describe('observability kernel move', () => {
  it('middleware/performance-monitoring shares one singleton with the kernel', () => {
    expect(legacyPerformanceMonitoring.performance_monitor).toBe(
      kernelPerformanceMonitoring.performance_monitor,
    );
    expect(legacyPerformanceMonitoring.record_cache_event).toBe(
      kernelPerformanceMonitoring.record_cache_event,
    );
    expect(legacyPerformanceMonitoring.get_performance_dashboard).toBe(
      kernelPerformanceMonitoring.get_performance_dashboard,
    );
    expect(legacyPerformanceMonitoring.reset_performance_metrics).toBe(
      kernelPerformanceMonitoring.reset_performance_metrics,
    );
    expect(legacyPerformanceMonitoring.mark_redis_usage).toBeTypeOf('function');
    expect(legacyPerformanceMonitoring.mark_mongodb_usage).toBeTypeOf('function');
    expect(legacyPerformanceMonitoring.mark_cache_result).toBeTypeOf('function');
    expect(kernelPerformanceMonitoring.performance_monitor).toBeInstanceOf(
      kernelPerformanceMonitoring.PerformanceMonitor,
    );
  });

  it('records a cache event through the legacy shim and reads it back via the kernel', () => {
    const monitor = kernelPerformanceMonitoring.performance_monitor;
    monitor.reset_metrics();
    try {
      expect(() =>
        legacyPerformanceMonitoring.record_cache_event(true, 'redis'),
      ).not.toThrow();
      const metrics = monitor.get_metrics();
      expect(metrics.redis_operations).toBe(1);
      expect(metrics.cache_hits).toBe(1);
      expect(metrics.cache_misses).toBe(0);
      expect(metrics.cache_hit_rate).toBe(100);
    } finally {
      kernelPerformanceMonitoring.reset_performance_metrics();
    }
  });

  it('services/infrastructure/database-optimization-service shim shares the kernel singleton', () => {
    expectSameRuntimeExports(
      legacyDatabaseOptimization,
      kernelDatabaseOptimization,
    );
    expect(legacyDatabaseOptimization.database_optimization_service).toBe(
      kernelDatabaseOptimization.database_optimization_service,
    );
    expect(legacyDatabaseOptimization.database_optimization_service).toBeInstanceOf(
      kernelDatabaseOptimization.DatabaseOptimizationService,
    );
  });
});

describe('caller identity after kernel moves', () => {
  it('getCaller() returns the safe default from the kernel', () => {
    expect(kernelCallerIdentity.getCaller).toBe(legacyCallerIdentity.getCaller);
    expect(kernelCallerIdentity.getCaller()).toEqual({
      user_id: DEFAULT_USER_ID,
      trusted: false,
      resolved: false,
    });
    expect(legacyCallerIdentity.getCaller()).toEqual(kernelCallerIdentity.getCaller());
  });

  it('caller context propagates through the shared AsyncLocalStorage', async () => {
    const identity = { user_id: 'kernel-test-user', trusted: false };
    const seen = await kernelCallerIdentity.runWithCaller(identity, async () => {
      await Promise.resolve();
      return legacyCallerIdentity.getCaller();
    });
    expect(seen).toEqual(identity);
    expect(kernelCallerIdentity.getCaller()).toEqual({
      user_id: DEFAULT_USER_ID,
      trusted: false,
      resolved: false,
    });
  });
});
