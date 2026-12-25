/**
 * F7.5 — Phase 7 documentation, cutover switches and diagram-equals-code.
 *
 * `docs/ARCHITECTURE.md` names the Phase 7 cutover components in the System
 * Design diagram and gains a `### Cutover & cleanup (Phase 7)` section,
 * `docs/CONFIGURATION.md` gains the cutover env-var table and
 * `docs/MIGRATIONS.md` gains the operator rollback switches. The structural
 * checks read the source files the docs describe so the diagram cannot drift
 * from the code; the tool-count mentions must keep the exact shapes
 * `mcp-tool-surface-docs.test.ts` sweeps.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCHITECTURE = readFileSync(new URL('../../../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
const CONFIGURATION = readFileSync(new URL('../../../docs/CONFIGURATION.md', import.meta.url), 'utf8');
const MIGRATIONS = readFileSync(new URL('../../../docs/MIGRATIONS.md', import.meta.url), 'utf8');

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const repo = (...parts: string[]): string => join(REPO_ROOT, ...parts);
const readRepo = (...parts: string[]): string => readFileSync(repo(...parts), 'utf8');

const PHASE7_HEADING = '### Cutover & cleanup (Phase 7)';
const PHASE6_HEADING = '### Data migration & hardening (Phase 6)';
const CONFIG_PHASE7_HEADING = '### Cutover & rollback switches (Phase 7)';
const MIGRATIONS_PHASE7_HEADING = 'Phase 7 cutover & rollback switches';

function systemDesignBlock(doc: string): string {
  const heading = doc.indexOf('### System Design');
  expect(heading, 'ARCHITECTURE.md must have a System Design section').toBeGreaterThan(-1);
  const open = doc.indexOf('```', heading);
  expect(open, 'System Design must open a fenced block').toBeGreaterThan(heading);
  const bodyStart = open + 3;
  const close = doc.indexOf('```', bodyStart);
  expect(close, 'System Design fenced block must close').toBeGreaterThan(bodyStart);
  return doc.slice(bodyStart, close);
}

describe('ARCHITECTURE.md — Phase 7 cutover & cleanup section', () => {
  it('names the cutover switches, components and rollback docs', () => {
    const required = [
      PHASE7_HEADING,
      'KATRA_STRICT_SCOPE',
      'ScopeViolationError',
      'katra:scheduler:leader',
      'KATRA_DISABLE_LEADER_LEASE',
      'KATRA_SCHEDULER_LEASE_KEY',
      'KATRA_SCHEDULER_LEASE_TTL_SECONDS',
      'scheduler: { loops, leader }',
      'memory-maintenance',
      'KATRA_DISABLE_DECAY_MAINTENANCE',
      'knowledge_relationships',
      'read-only historical',
      'MIN_VECTOR_COSINE',
      'COGNITIVE_CONTROL_ENABLED',
      'evidence-gated',
      'docs/CONFIGURATION.md',
      'docs/MIGRATIONS.md',
    ];
    for (const token of required) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must mention ${token}`).toContain(token);
    }
  });

  it('places the Phase 7 section after Phase 6 and before the Data Model section', () => {
    const phase5 = ARCHITECTURE.indexOf('### Connectors and external sidecars (Phase 5)');
    const phase6 = ARCHITECTURE.indexOf(PHASE6_HEADING);
    const phase7 = ARCHITECTURE.indexOf(PHASE7_HEADING);
    const dataModel = ARCHITECTURE.indexOf('### Data Model');

    expect(phase5).toBeGreaterThan(-1);
    expect(phase6).toBeGreaterThan(-1);
    expect(phase7).toBeGreaterThan(-1);
    expect(dataModel).toBeGreaterThan(-1);
    expect(phase5).toBeLessThan(phase6);
    expect(phase6).toBeLessThan(phase7);
    expect(phase7).toBeLessThan(dataModel);
    expect(ARCHITECTURE.split(PHASE7_HEADING)).toHaveLength(2);
  });

  it('records the strict-scope, leader-lease, maintenance, graph-writer and retrieval cutovers', () => {
    const required = [
      'buildScopeFilter',
      'resolveUserId()',
      'startRuntime()',
      'leaderLease',
      'LeaderLeaseStatus',
      'startDecayMaintenance',
      'stopDecayMaintenance',
      'BackgroundProcessor',
      'SemanticMemoryService',
      'MemorySynthesisService',
      'knowledge_nodes',
      'memory_nodes',
      'memory_edges',
      'knowledge-graph-backfill',
      'knowledge-graph-dual-read.ts',
      'vector_search',
      'search_memories',
      'bestCosine',
      'blendedScore',
      'allocate_gated',
      'retrieval-parity',
      'feature-gate matrix',
    ];
    for (const token of required) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must mention ${token}`).toContain(token);
    }
  });
});

describe('ARCHITECTURE.md — System Design diagram names the Phase 7 components', () => {
  it('the fenced diagram contains leader lease, strict scope and memory-maintenance', () => {
    const diagram = systemDesignBlock(ARCHITECTURE);
    expect(diagram).toContain('leader lease');
    expect(diagram).toContain('strict scope');
    expect(diagram).toContain('memory-maintenance');
  });
});

describe('docs/CONFIGURATION.md — cutover & rollback switch table', () => {
  it('contains the Phase 7 section and every cutover env var', () => {
    expect(CONFIGURATION).toContain(CONFIG_PHASE7_HEADING);

    const required = [
      'KATRA_STRICT_SCOPE',
      'KATRA_DISABLE_LEADER_LEASE',
      'KATRA_SCHEDULER_LEASE_KEY',
      'KATRA_SCHEDULER_LEASE_TTL_SECONDS',
      'KATRA_DISABLE_DECAY_MAINTENANCE',
      'KATRA_DISABLE_SCHEDULERS',
      'KATRA_DISABLE_DATA_MIGRATIONS',
      'KATRA_DECAY_MAINTENANCE_INTERVAL_MS',
    ];
    for (const token of required) {
      expect(CONFIGURATION, `CONFIGURATION.md must mention ${token}`).toContain(token);
    }
  });

  it('documents the switch defaults and the legacy fallback', () => {
    const required = [
      'katra:scheduler:leader',
      '600',
      'ScopeViolationError',
      'DEFAULT_USER_ID',
      'buildScopeFilter',
      'memory-maintenance',
      '21600000',
      'positive integer',
    ];
    for (const token of required) {
      expect(CONFIGURATION, `CONFIGURATION.md must mention ${token}`).toContain(token);
    }
  });

  it('places the cutover table after Background Processing and before Multi-Tenancy', () => {
    const background = CONFIGURATION.indexOf('### Background Processing');
    const cutover = CONFIGURATION.indexOf(CONFIG_PHASE7_HEADING);
    const multiTenancy = CONFIGURATION.indexOf('### Multi-Tenancy');

    expect(background).toBeGreaterThan(-1);
    expect(cutover).toBeGreaterThan(-1);
    expect(multiTenancy).toBeGreaterThan(-1);
    expect(background).toBeLessThan(cutover);
    expect(cutover).toBeLessThan(multiTenancy);
    expect(CONFIGURATION.split(CONFIG_PHASE7_HEADING)).toHaveLength(2);
  });
});

describe('docs/MIGRATIONS.md — Phase 7 cutover & rollback switches', () => {
  it('documents the runtime rollback switches and retired graph writer', () => {
    const required = [
      MIGRATIONS_PHASE7_HEADING,
      'KATRA_STRICT_SCOPE=0',
      'KATRA_DISABLE_LEADER_LEASE=1',
      'KATRA_DISABLE_DECAY_MAINTENANCE=1',
      'strict-scope-gate',
      'runtime-leader-lease',
      'memory-maintenance-loop',
      'legacy-graph-writer-retired',
      'reverseRegisteredDataMigration',
      'knowledge-graph-backfill',
      'memory_nodes',
      'memory_edges',
      'read-only historical',
    ];
    for (const token of required) {
      expect(MIGRATIONS, `MIGRATIONS.md must mention ${token}`).toContain(token);
    }
  });

  it('lists the Phase 7 and Phase 6 hardening suites and their files exist', () => {
    const suites = [
      'strict-scope-gate',
      'runtime-leader-lease',
      'memory-maintenance-loop',
      'legacy-graph-writer-retired',
      'migration-build-index-ttl',
      'data-migrations-framework',
      'knowledge-graph-migration',
      'legacy-mission-migration',
      'scope-salience-migration',
      'auth-scope-tenant-integration',
      'scheduler-leader-election',
      'background-processor-lease-outage',
      'retrieval-parity',
      'feature-gate-matrix',
    ];
    for (const suite of suites) {
      expect(MIGRATIONS, `${suite} missing from MIGRATIONS.md`).toContain(suite);
    }
    const phase7Tests = [
      'tests/unit/strict-scope-gate.test.ts',
      'tests/unit/runtime-leader-lease.test.ts',
      'tests/unit/memory-maintenance-loop.test.ts',
      'tests/unit/legacy-graph-writer-retired.test.ts',
    ];
    for (const testFile of phase7Tests) {
      expect(MIGRATIONS, `${testFile} missing from MIGRATIONS.md`).toContain(testFile);
      expect(existsSync(repo('server', testFile)), testFile).toBe(true);
    }
  });
});

describe('architecture-docs-phase7 — diagram equals code', () => {
  it('runtime.ts wires the memory-maintenance loop and default leader lease', () => {
    const runtime = readRepo('server/src/composition/runtime.ts');
    expect(runtime).toContain('memory-maintenance');
    expect(runtime).toContain('KATRA_DISABLE_LEADER_LEASE');
    expect(runtime).toContain('katra:scheduler:leader');
  });

  it('memory-scope-service.ts implements the strict scope gate', () => {
    const scope = readRepo('server/src/services/memory/memory-scope-service.ts');
    expect(scope).toContain('ScopeViolationError');
    expect(scope).toContain('KATRA_STRICT_SCOPE');
  });

  it('health-routes-service.ts reports loop and leader status', () => {
    const health = readRepo('server/src/services/orchestration/health-routes-service.ts');
    expect(health).toContain('getLeaderLeaseStatus');
    expect(health).toContain('getLoopStatus');
  });

  it('the legacy graph writer is retired from semantic and synthesis services', () => {
    const semantic = readRepo('server/src/services/memory/semantic-memory-service.ts');
    expect(semantic).not.toContain(".collection('memory_nodes')");
    expect(semantic).not.toContain(".collection('memory_edges')");

    const synthesis = readRepo('server/src/services/memory/memory-synthesis-service.ts');
    expect(synthesis).not.toContain(".collection('memory_nodes')");
    expect(synthesis).not.toContain(".collection('memory_edges')");
    expect(synthesis).toContain("assertVaultCollectionAllowed('knowledge_nodes'");
  });

  it('background-processor.ts no longer owns decay maintenance', () => {
    const processor = readRepo('server/src/services/processing/background-processor.ts');
    expect(processor).not.toContain('MemoryDecayService');
  });

  it('every block directory named in the diagram exists', () => {
    const dirs = [
      'server/src/composition',
      'server/src/kernel',
      'server/src/services/memory',
      'server/src/services/processing',
      'server/src/services/mission-cognition',
      'server/src/services/integration',
      'server/src/services/orchestration',
    ];
    for (const dir of dirs) {
      expect(existsSync(repo(dir)), dir).toBe(true);
    }
  });
});

describe('architecture-docs-phase7 — tool-count mentions keep the swept shapes exact', () => {
  it('ARCHITECTURE.md keeps the 110-tool shapes intact', () => {
    const registeredTools = [...ARCHITECTURE.matchAll(/\*\*(\d+) registered tools\*\*/g)].map(
      (match) => Number(match[1]),
    );
    expect(registeredTools.length).toBeGreaterThanOrEqual(2);
    for (const value of registeredTools) expect(value).toBe(110);

    expect(ARCHITECTURE.match(/### MCP Tools \(110,/g) ?? []).toHaveLength(1);

    const toolsComma = [...ARCHITECTURE.matchAll(/\((\d+) tools,/g)].map((match) =>
      Number(match[1]),
    );
    expect(toolsComma.length).toBeGreaterThanOrEqual(1);
    for (const value of toolsComma) expect(value).toBe(110);
  });
});
