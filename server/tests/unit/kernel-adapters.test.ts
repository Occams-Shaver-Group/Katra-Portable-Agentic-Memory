/**
 * Unit tests: Kernel adapters (F1.4)
 *
 * Verifies the legacy import paths for the LLM, embedding, S3 and vault core
 * modules are thin re-export shims over the dependency-free kernel modules
 * (single module instance, identical exports) — and, since F5.4, the vault
 * capability/drivers shims re-export the Integrations-owned modules — and
 * spot-checks the behaviour through the kernel facade.
 */
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';

import * as legacyLlmService from '../../src/services/infrastructure/llm-service.js';
import * as kernelLlmService from '../../src/kernel/llm/llm-service.js';
import * as legacyUsageLedger from '../../src/services/infrastructure/llm-usage-ledger.js';
import * as kernelUsageLedger from '../../src/kernel/llm/llm-usage-ledger.js';
import * as kernelCapabilityCard from '../../src/kernel/llm/capability-card.js';
import * as legacyEmbeddingService from '../../src/services/infrastructure/embedding-service.js';
import * as kernelEmbeddingService from '../../src/kernel/embedding/embedding-service.js';
import * as legacyVectorRanking from '../../src/services/memory/vector-ranking.js';
import * as kernelVectorRanking from '../../src/kernel/embedding/vector-ranking.js';
import * as legacyS3AssetService from '../../src/services/infrastructure/s3-asset-service.js';
import * as kernelS3AssetService from '../../src/kernel/storage/s3-asset-service.js';

import * as legacyVaultStore from '../../src/services/vault/store.js';
import * as kernelVaultStore from '../../src/kernel/vault/store.js';
import * as legacyVaultCrypto from '../../src/services/vault/crypto.js';
import * as kernelVaultCrypto from '../../src/kernel/vault/crypto.js';
import * as legacyVaultAuth from '../../src/services/vault/auth.js';
import * as kernelVaultAuth from '../../src/kernel/vault/auth.js';
import * as legacyVaultCapability from '../../src/services/vault/capability.js';
import * as integrationVaultCapability from '../../src/services/integration/vault/capability.js';
import * as legacyVaultDenylist from '../../src/services/vault/denylist.js';
import * as kernelVaultDenylist from '../../src/kernel/vault/denylist.js';
import * as legacyVaultTotp from '../../src/services/vault/totp.js';
import * as kernelVaultTotp from '../../src/kernel/vault/totp.js';
import * as legacyVaultDrivers from '../../src/services/vault/drivers/index.js';
import * as integrationVaultDrivers from '../../src/services/integration/vault/drivers/index.js';
import * as legacyAgentmailDriver from '../../src/services/vault/drivers/agentmail.js';
import * as integrationAgentmailDriver from '../../src/services/integration/vault/drivers/agentmail.js';

import { DEFAULT_SHARED_ID as kernelSharedId } from '../../src/kernel/config/defaults.js';
import { DEFAULT_SHARED_ID as writeScopeSharedId } from '../../src/services/memory/write-scope-policy.js';
import { DEFAULT_USER_ID as kernelUserId } from '../../src/kernel/config/defaults.js';
import { DEFAULT_USER_ID as memoryScopeUserId } from '../../src/services/memory/memory-scope-service.js';

function expectSameRuntimeExports(
  legacy: Record<string, unknown>,
  kernel: Record<string, unknown>,
): void {
  expect(Object.keys(legacy).sort()).toEqual(Object.keys(kernel).sort());
  for (const name of Object.keys(kernel)) {
    expect(legacy[name], `export ${name}`).toBe(kernel[name]);
  }
}

describe('kernel adapter shims — identity', () => {
  it('llm-service shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyLlmService, kernelLlmService);
    expect(legacyLlmService.llmService).toBe(kernelLlmService.llmService);
    expect(legacyLlmService.LLMService).toBe(kernelLlmService.LLMService);
    expect(legacyLlmService.validateBaseUrl).toBe(kernelLlmService.validateBaseUrl);
  });

  it('llm-usage-ledger shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyUsageLedger, kernelUsageLedger);
    expect(legacyUsageLedger.beginUsageCall).toBe(kernelUsageLedger.beginUsageCall);
    expect(legacyUsageLedger.extractUsage).toBe(kernelUsageLedger.extractUsage);
  });

  it('capability-card resolves to the single kernel module instance', async () => {
    const reimported = await import('../../src/kernel/llm/capability-card.js');
    expect(reimported).toBe(kernelCapabilityCard);
    expect(Object.keys(kernelCapabilityCard)).toEqual(['CAPABILITY_CARD']);
  });

  it('embedding-service shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyEmbeddingService, kernelEmbeddingService);
    expect(legacyEmbeddingService.embeddingService).toBe(kernelEmbeddingService.embeddingService);
    expect(legacyEmbeddingService.EmbeddingService).toBe(kernelEmbeddingService.EmbeddingService);
  });

  it('vector-ranking shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyVectorRanking, kernelVectorRanking);
    expect(legacyVectorRanking.bestCosine).toBe(kernelVectorRanking.bestCosine);
    expect(legacyVectorRanking.blendedScore).toBe(kernelVectorRanking.blendedScore);
  });

  it('s3-asset-service shim re-exports the kernel module instance', () => {
    expectSameRuntimeExports(legacyS3AssetService, kernelS3AssetService);
    expect(legacyS3AssetService.s3_asset_service).toBe(kernelS3AssetService.s3_asset_service);
    expect(legacyS3AssetService.S3AssetService).toBe(kernelS3AssetService.S3AssetService);
  });

  it('vault core shims re-export the kernel module instances', () => {
    expectSameRuntimeExports(legacyVaultStore, kernelVaultStore);
    expectSameRuntimeExports(legacyVaultCrypto, kernelVaultCrypto);
    expectSameRuntimeExports(legacyVaultAuth, kernelVaultAuth);
    expectSameRuntimeExports(legacyVaultDenylist, kernelVaultDenylist);
    expectSameRuntimeExports(legacyVaultTotp, kernelVaultTotp);
  });

  it('vault capability and driver shims re-export the Integrations module instances (F5.4)', () => {
    expectSameRuntimeExports(legacyVaultCapability, integrationVaultCapability);
    expectSameRuntimeExports(legacyVaultDrivers, integrationVaultDrivers);
    expectSameRuntimeExports(legacyAgentmailDriver, integrationAgentmailDriver);
  });

  it('the vault capability and drivers no longer live in the kernel (F5.4)', () => {
    for (const path of [
      '../../src/kernel/vault/capability.ts',
      '../../src/kernel/vault/drivers/index.ts',
      '../../src/kernel/vault/drivers/agentmail.ts',
    ]) {
      expect(existsSync(new URL(path, import.meta.url)), path).toBe(false);
    }
    for (const path of [
      '../../src/services/integration/vault/capability.ts',
      '../../src/services/integration/vault/drivers/index.ts',
      '../../src/services/integration/vault/drivers/agentmail.ts',
    ]) {
      expect(existsSync(new URL(path, import.meta.url)), path).toBe(true);
    }
  });

  it('vault registry is a single instance shared across old and integration paths', () => {
    const driver = {
      service: 'kernel-adapters-test',
      ops: { ping: async () => 'pong' },
    };
    legacyVaultDrivers.registerDriver(driver);
    expect(integrationVaultDrivers.getDriver('kernel-adapters-test')).toBe(driver);
    integrationVaultDrivers.registerDriver({ ...driver, service: 'kernel-adapters-test-2' });
    expect(legacyVaultDrivers.getDriver('kernel-adapters-test-2')?.service).toBe(
      'kernel-adapters-test-2',
    );
  });

  it('default constants still resolve through both paths', () => {
    expect(writeScopeSharedId).toBe(kernelSharedId);
    expect(kernelSharedId).toBe('my-team');
    expect(memoryScopeUserId).toBe(kernelUserId);
    expect(kernelUserId).toBe(process.env.KATRA_USER_ID || 'katra');
  });
});

describe('kernel adapters — behaviour spot-checks', () => {
  it('kernel denylist blocks a denylisted collection and allows a normal one', () => {
    expect(() => kernelVaultDenylist.assertVaultCollectionAllowed('secrets', 'unit-test')).toThrow(
      /denylisted collection 'secrets'/,
    );
    expect(() => kernelVaultDenylist.assertVaultCollectionAllowed('episodic_events', 'unit-test')).not.toThrow();
    expect(kernelVaultDenylist.isVaultDenylisted('secrets')).toBe(true);
    expect(kernelVaultDenylist.isVaultDenylisted('episodic_events')).toBe(false);
  });

  it('kernel vector ranking orders matches by similarity then recency', () => {
    const query = [1, 0, 0];
    const exact = kernelVectorRanking.bestCosine(query, [1, 0, 0]);
    const orthogonal = kernelVectorRanking.bestCosine(query, [0, 1, 0]);
    expect(exact).toBeGreaterThan(orthogonal);
    expect(exact).toBeCloseTo(1, 6);
    expect(orthogonal).toBeCloseTo(0, 6);

    // A match in a window beats an unrelated pooled vector.
    const windowed = kernelVectorRanking.bestCosine(query, [0, 1, 0], [[0, 1, 0], [1, 0, 0]], 3);
    expect(windowed).toBeCloseTo(1, 6);

    const fresh = kernelVectorRanking.blendedScore(0.8, new Date());
    const old = kernelVectorRanking.blendedScore(0.8, new Date(Date.now() - 90 * 86400_000));
    expect(fresh).toBeGreaterThan(old);
    expect(old).toBeGreaterThanOrEqual(0.8 * kernelVectorRanking.RECENCY_FLOOR);
  });

  it('kernel capability card is a non-empty string', () => {
    expect(typeof kernelCapabilityCard.CAPABILITY_CARD).toBe('string');
    expect(kernelCapabilityCard.CAPABILITY_CARD.length).toBeGreaterThan(0);
    expect(kernelCapabilityCard.CAPABILITY_CARD).toContain('KATRA');
  });
});
