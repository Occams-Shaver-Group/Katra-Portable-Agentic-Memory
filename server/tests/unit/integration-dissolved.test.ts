/**
 * F5.1 — `services/integration` dissolved (K4).
 *
 * `services/integration/` was an inverted block: it now holds only the
 * connector modules (`agmt-affect-client.ts`, the F5.2 `connector-registry.ts`
 * and the F5.4 `vault/` capability + drivers) — no shims, no internal
 * modules. This suite pins the dissolution:
 *
 *  - the directory holds ONLY the connector modules, and `agmt-affect-client.ts`
 *    has no imports into Katra's internal service blocks (it is fetch-based and
 *    dependency-free);
 *  - `connector-registry.ts` imports only connector/vault-driver modules and
 *    never reaches into Katra's internal service blocks;
 *  - every internal module now lives at its domain home and still exports its
 *    public surface;
 *  - the two kernel re-export shims (`capability-card`, `tenant-service`) are
 *    deleted and their kernel modules are imported directly;
 *  - the old paths no longer exist, including
 *    `services/processing/compaction-queue-service.ts`.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as agmtAffectClient from '../../src/services/integration/agmt-affect-client.js';
import * as entityResolver from '../../src/services/memory/entity-resolver.js';
import * as knowledgeGraphFactory from '../../src/services/memory/knowledge-graph-factory.js';
import * as compactionQueue from '../../src/services/memory/compaction-queue-service.js';
import * as personalityConfig from '../../src/services/orchestration/personality-config-service.js';
import * as personalityDeprecation from '../../src/services/orchestration/personality-deprecation-telemetry.js';
import * as personalityProfiles from '../../src/services/orchestration/personality-profiles.js';
import * as personalityProfilesGenerated from '../../src/services/orchestration/personality-profiles.generated.js';
import * as kernelCapabilityCard from '../../src/kernel/llm/capability-card.js';
import * as kernelTenantService from '../../src/kernel/tenant/tenant-service.js';

const here = dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = resolve(here, '../..');
const src = (...parts: string[]): string => join(SERVER_ROOT, 'src', ...parts);

const INTEGRATION_DIR = src('services', 'integration');

const OLD_PATHS = [
  src('services', 'integration', 'entity-resolver.ts'),
  src('services', 'integration', 'knowledge-graph-factory.ts'),
  src('services', 'integration', 'personality-config-service.ts'),
  src('services', 'integration', 'personality-deprecation-telemetry.ts'),
  src('services', 'integration', 'personality-profiles.ts'),
  src('services', 'integration', 'personality-profiles.generated.ts'),
  src('services', 'integration', 'capability-card.ts'),
  src('services', 'integration', 'tenant-service.ts'),
  src('services', 'processing', 'compaction-queue-service.ts'),
  src('kernel', 'vault', 'capability.ts'),
  src('kernel', 'vault', 'drivers', 'index.ts'),
  src('kernel', 'vault', 'drivers', 'agentmail.ts'),
];

const NEW_HOMES = [
  src('services', 'memory', 'entity-resolver.ts'),
  src('services', 'memory', 'knowledge-graph-factory.ts'),
  src('services', 'memory', 'compaction-queue-service.ts'),
  src('services', 'orchestration', 'personality-config-service.ts'),
  src('services', 'orchestration', 'personality-deprecation-telemetry.ts'),
  src('services', 'orchestration', 'personality-profiles.ts'),
  src('services', 'orchestration', 'personality-profiles.generated.ts'),
  src('services', 'integration', 'vault', 'capability.ts'),
  src('services', 'integration', 'vault', 'drivers', 'index.ts'),
  src('services', 'integration', 'vault', 'drivers', 'agentmail.ts'),
];

/** Extract every module specifier the file imports or re-exports. */
function moduleSpecifiers(source: string): string[] {
  const specs = new Set<string>();
  const patterns = [
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) specs.add(match[1]);
  }
  return [...specs].sort();
}

describe('services/integration holds only the AGMT external connector', () => {
  it('contains exactly the connector modules — no shims, no internal modules', () => {
    const entries = readdirSync(INTEGRATION_DIR).sort();
    expect(entries).toEqual(['agmt-affect-client.ts', 'connector-registry.ts', 'vault']);
  });

  it('agmt-affect-client.ts imports nothing from the internal service blocks', () => {
    const source = readFileSync(join(INTEGRATION_DIR, 'agmt-affect-client.ts'), 'utf8');
    const specifiers = moduleSpecifiers(source);

    // The connector is fetch-based: it has no module imports at all.
    expect(specifiers).toEqual([]);
    for (const forbidden of [
      'services/memory/',
      'services/processing/',
      'services/orchestration/',
      'services/mission-cognition/',
      'services/infrastructure/',
    ]) {
      expect(source).not.toContain(forbidden);
    }
    // It is still the real connector surface.
    expect(typeof agmtAffectClient.pinAffect).toBe('function');
    expect(typeof agmtAffectClient.affectSearch).toBe('function');
    expect(typeof agmtAffectClient.agmtAffectConfig).toBe('function');
    expect(typeof agmtAffectClient.affectLaneStats).toBe('function');
  });

  it('connector-registry.ts stays connector-only — no internal service blocks', () => {
    const source = readFileSync(join(INTEGRATION_DIR, 'connector-registry.ts'), 'utf8');
    const specifiers = moduleSpecifiers(source);

    expect(specifiers).toEqual([
      './agmt-affect-client.js',
      './vault/drivers/agentmail.js',
      './vault/drivers/index.js',
    ]);
    for (const forbidden of [
      'services/memory/',
      'services/processing/',
      'services/orchestration/',
      'services/mission-cognition/',
      'services/infrastructure/',
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});

describe('moved modules live at their domain homes with the same public surface', () => {
  it('every new home exists and every old path (and both shims) is gone', () => {
    for (const path of NEW_HOMES) expect(existsSync(path), path).toBe(true);
    for (const path of OLD_PATHS) expect(existsSync(path), path).toBe(false);
  });

  it('the vault capability and drivers live under services/integration/vault, not kernel/vault (F5.4)', () => {
    for (const path of [
      src('services', 'integration', 'vault', 'capability.ts'),
      src('services', 'integration', 'vault', 'drivers', 'index.ts'),
      src('services', 'integration', 'vault', 'drivers', 'agentmail.ts'),
    ]) {
      expect(existsSync(path), path).toBe(true);
    }
    for (const path of [
      src('kernel', 'vault', 'capability.ts'),
      src('kernel', 'vault', 'drivers', 'index.ts'),
      src('kernel', 'vault', 'drivers', 'agentmail.ts'),
    ]) {
      expect(existsSync(path), path).toBe(false);
    }
  });

  it('entity-resolver exports the singleton resolver at services/memory', () => {
    expect(entityResolver.entityResolver).toBeDefined();
    expect(typeof entityResolver.entityResolver.resolveEntity).toBe('function');
  });

  it('knowledge-graph-factory exports all four service getters at services/memory', () => {
    for (const name of [
      'getSemanticMemoryService',
      'getCompactionQueueService',
      'getMemorySynthesisService',
      'getProspectiveMemoryService',
    ] as const) {
      expect(typeof knowledgeGraphFactory[name], name).toBe('function');
    }
    expect(knowledgeGraphFactory.goalsAccess).toBeDefined();
    expect(typeof knowledgeGraphFactory.goalsAccess.readwrite).toBe('boolean');
  });

  it('compaction-queue-service exports CompactionQueueService at services/memory', () => {
    expect(typeof compactionQueue.CompactionQueueService).toBe('function');
    expect(compactionQueue.CompactionQueueService.prototype.queueTurnDiff).toBeTypeOf('function');
    expect(compactionQueue.CompactionQueueService.prototype.registerUserActivity).toBeTypeOf('function');
    expect(compactionQueue.CompactionQueueService.prototype.getQueueDepth).toBeTypeOf('function');
  });

  it('personality-profiles exports the registry surface at services/orchestration', () => {
    expect(typeof personalityProfiles.profile).toBe('function');
    expect(personalityProfiles.PROFILES).toBeDefined();
    expect(Array.isArray(personalityProfiles.PROFILE_NAMES)).toBe(true);
    expect(personalityProfiles.PROFILE_NAMES).toContain('balanced');
    expect(personalityProfiles.AGENT_MESSAGE_WEIGHT).toBe(10);
    expect(Array.isArray(personalityProfiles.ALL_SOURCES)).toBe(true);
    expect(personalityProfiles.RECOMMENDED_BUDGETS).toBeDefined();
    expect(personalityProfiles.DEFAULT_FLOORS).toBeDefined();
  });

  it('personality-profiles.generated exports the generated registry at services/orchestration', () => {
    expect(personalityProfilesGenerated.REGISTRY_VERSION).toBe('1.0');
    expect(personalityProfilesGenerated.AGENT_MESSAGE_WEIGHT).toBe(10);
    expect(typeof personalityProfilesGenerated.PROFILE_DATA).toBe('object');
    expect(personalityProfilesGenerated.ALL_SOURCES).toEqual(personalityProfiles.ALL_SOURCES);
  });

  it('personality-config-service exports the resolver and learning surface at services/orchestration', () => {
    for (const name of [
      'personalityConfigKey',
      'perIdentityPersonalityEnabled',
      'resolvePersonalityConfig',
      'snapshotPersonalityConfig',
      'effectivePersonalityConfig',
      'sanitizePersonalityPatch',
      'updatePersonalityConfig',
      'proposeBoundedDelta',
      'listDeltaProposals',
    ] as const) {
      expect(typeof personalityConfig[name], name).toBe('function');
    }
    expect(personalityConfig.LEGACY_PERSONALITY_CONFIG_KEY).toBe('personality_config');
    expect(personalityConfig.LEARNING_POLICY).toBeDefined();
    expect(personalityConfig.LEARNING_BOUNDS).toBeDefined();
    expect(personalityConfig.DELTA_PROPOSAL_COLLECTION).toBe('personality_delta_proposals');
    expect(personalityConfig.WEEK_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(personalityConfig.PersonalityAccessError).toBeDefined();
    expect(personalityConfig.PersonalityWriteConflictError).toBeDefined();
  });

  it('personality-deprecation-telemetry exports the telemetry surface at services/orchestration', () => {
    for (const name of [
      'utcDay',
      'deprecationEventKey',
      'ensureDeprecationIndexes',
      'notePersonalityDeprecation',
      'countPersonalityDeprecationEvents',
      'resetDeprecationThrottle',
    ] as const) {
      expect(typeof personalityDeprecation[name], name).toBe('function');
    }
    expect(personalityDeprecation.DEPRECATION_EVENT_COLLECTION).toBe('personality_deprecation_events');
    expect(personalityDeprecation.DEPRECATION_TTL_DAYS).toBe(30);
    expect(personalityDeprecation.MIN_WRITE_INTERVAL_MS).toBe(60_000);
    expect(personalityDeprecation.DEPRECATION_KINDS).toEqual([
      'legacy_read',
      'no_user_id_path',
      'legacy_write',
    ]);
  });
});

describe('deleted kernel shims resolve to the kernel modules directly', () => {
  it('capability-card is the kernel module, not an integration shim', () => {
    expect(existsSync(src('services', 'integration', 'capability-card.ts'))).toBe(false);
    expect(existsSync(src('kernel', 'llm', 'capability-card.ts'))).toBe(true);
    expect(typeof kernelCapabilityCard.CAPABILITY_CARD).toBe('string');
    expect(kernelCapabilityCard.CAPABILITY_CARD.length).toBeGreaterThan(0);
  });

  it('tenant-service is the kernel module, not an integration shim', () => {
    expect(existsSync(src('services', 'integration', 'tenant-service.ts'))).toBe(false);
    expect(existsSync(src('kernel', 'tenant', 'tenant-service.ts'))).toBe(true);
    expect(typeof kernelTenantService.resolveTenant).toBe('function');
    expect(typeof kernelTenantService.initTenantSystem).toBe('function');
    expect(typeof kernelTenantService.createTenant).toBe('function');
  });
});
