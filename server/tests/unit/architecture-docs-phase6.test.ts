/**
 * F6.9 — Phase 6 architecture documentation and migration runbook match the code.
 *
 * `docs/ARCHITECTURE.md` gains the `### Data migration & hardening (Phase 6)`
 * section describing the kernel data-migration framework, the four Phase 6
 * backfill migrations and the hardening suites; `docs/MIGRATIONS.md` is the
 * operator runbook for boot order, reconciliation reports, dry runs, rollback,
 * index/TTL verification and the hardening suites. Every path either document
 * names must exist on disk, and the tool-count mentions must keep the exact
 * shapes `mcp-tool-surface-docs.test.ts` sweeps.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCHITECTURE = readFileSync(new URL('../../../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
const MIGRATIONS = readFileSync(new URL('../../../docs/MIGRATIONS.md', import.meta.url), 'utf8');

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const repo = (...parts: string[]): string => join(REPO_ROOT, ...parts);

const PHASE6_HEADING = '### Data migration & hardening (Phase 6)';
const PHASE5_HEADING = '### Connectors and external sidecars (Phase 5)';

describe('ARCHITECTURE.md — Phase 6 data migration & hardening section', () => {
  it('names the framework, ledger, kill switch, migrations and hardening tokens', () => {
    const required = [
      PHASE6_HEADING,
      'data-migrations.ts',
      'data_migrations',
      'migration_snapshots',
      'KATRA_DISABLE_DATA_MIGRATIONS',
      'knowledge-graph-backfill',
      'legacy-mission-backfill',
      'scope-data-backfill',
      'salience-input-backfill',
      'legacy_source',
      'MIN_VECTOR_COSINE',
      'startRegisteredLoops({ leaderLease })',
      'getLeaderLeaseStatus()',
      'me_ttl',
      'cb_ttl',
      'docs/MIGRATIONS.md',
    ];
    for (const token of required) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must mention ${token}`).toContain(token);
    }
  });

  it('places the Phase 6 section after Phase 5 and before the Data Model section', () => {
    const phase6 = ARCHITECTURE.indexOf(PHASE6_HEADING);
    const phase5 = ARCHITECTURE.indexOf(PHASE5_HEADING);
    const dataModel = ARCHITECTURE.indexOf('### Data Model');

    expect(phase5).toBeGreaterThan(-1);
    expect(phase6).toBeGreaterThan(-1);
    expect(dataModel).toBeGreaterThan(-1);
    expect(phase5).toBeLessThan(phase6);
    expect(phase6).toBeLessThan(dataModel);
    expect(ARCHITECTURE.split(PHASE6_HEADING)).toHaveLength(2);
  });

  it('mentions data-migrations.ts in the repository-tree bootstrap notes', () => {
    expect(ARCHITECTURE).toMatch(/#\s+bootstrap\/[^\n]*data-migrations\.ts/);
  });

  it('points at the runbook and names the four Phase 6 migration ids', () => {
    expect(ARCHITECTURE).toContain('Rollback and reconciliation runbook: docs/MIGRATIONS.md');
  });
});

describe('docs/MIGRATIONS.md — operator runbook', () => {
  it('exists and contains the required headings and tokens', () => {
    expect(existsSync(repo('docs/MIGRATIONS.md'))).toBe(true);

    const required = [
      'What runs at boot',
      'Reconciliation reports',
      'Dry run',
      'Rollback',
      'Index/TTL verification',
      'Hardening suites',
      'imagination-baseline-fixture',
      'reverseRegisteredDataMigration',
      'scanned === migrated + skipped + conflicts',
    ];
    for (const token of required) {
      expect(MIGRATIONS, `MIGRATIONS.md must mention ${token}`).toContain(token);
    }
  });

  it('documents the migration ids, ledger, snapshots and kill switch', () => {
    const required = [
      'runDatabaseMigrations',
      'runRegisteredDataMigrations',
      'data_migrations',
      'migration_snapshots',
      'KATRA_DISABLE_DATA_MIGRATIONS',
      'knowledge-graph-backfill',
      'legacy-mission-backfill',
      'scope-data-backfill',
      'salience-input-backfill',
      'MigrationReport',
      'me_ttl',
      'cb_ttl',
      '_expires_at',
      'expireAfterSeconds: 0',
    ];
    for (const token of required) {
      expect(MIGRATIONS, `MIGRATIONS.md must mention ${token}`).toContain(token);
    }
  });

  it('provides a dry-run snippet against the built output and the hardening command', () => {
    expect(MIGRATIONS).toContain("from './build/kernel/bootstrap/data-migrations.js'");
    expect(MIGRATIONS).toContain('dryRun: true');
    expect(MIGRATIONS).toMatch(/only: \['[a-z-]+'\]/);
    expect(MIGRATIONS).toContain('npx vitest run');
  });

  it('lists the known baseline failure as the only expected failure', () => {
    expect(MIGRATIONS).toContain('tests/unit/imagination-baseline-fixture.test.ts');
    expect(MIGRATIONS).toContain('1 test');
  });
});

describe('architecture-docs-phase6 — every path the docs name exists on disk', () => {
  it('the Phase 6 source modules and runbook exist', () => {
    const present = [
      repo('server/src/kernel/bootstrap/data-migrations.ts'),
      repo('server/src/services/memory/knowledge-graph-migration.ts'),
      repo('server/src/services/memory/knowledge-graph-dual-read.ts'),
      repo('server/src/services/mission-cognition/legacy-mission-migration.ts'),
      repo('server/src/services/memory/scope-data-migration.ts'),
      repo('server/src/services/processing/salience-data-migration.ts'),
      repo('docs/MIGRATIONS.md'),
    ];
    for (const path of present) expect(existsSync(path), path).toBe(true);
  });

  it('every hardening test file named in the runbook exists', () => {
    const testFiles = [
      'tests/unit/migration-build-index-ttl.test.ts',
      'tests/unit/data-migrations-framework.test.ts',
      'tests/unit/knowledge-graph-migration.test.ts',
      'tests/unit/legacy-mission-migration.test.ts',
      'tests/unit/scope-salience-migration.test.ts',
      'tests/security/auth-scope-tenant-integration.test.ts',
      'tests/unit/scheduler-leader-election.test.ts',
      'tests/unit/background-processor-lease-outage.test.ts',
      'tests/unit/retrieval-parity.test.ts',
      'tests/unit/feature-gate-matrix.test.ts',
    ];
    for (const testFile of testFiles) {
      expect(MIGRATIONS, `${testFile} missing from runbook`).toContain(testFile);
      expect(existsSync(repo('server', testFile)), testFile).toBe(true);
    }
  });

  it('the runbook names no migration module path that does not exist', () => {
    const paths = [
      ...new Set(
        (MIGRATIONS.match(/server\/src\/[A-Za-z0-9_./-]+\.ts/g) ?? []).map((match) =>
          match.replace(/[.,;:)]+$/, ''),
        ),
      ),
    ];
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(existsSync(repo(path)), path).toBe(true);
  });
});

describe('architecture-docs-phase6 — tool-count mentions keep the swept shapes exact', () => {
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
