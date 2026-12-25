/**
 * F5.3 — Phase 5 architecture documentation matches the code.
 *
 * `docs/ARCHITECTURE.md` used to describe `services/integration/` as holding
 * "personality, pubsub, tenant, knowledge-graph factory" (F5.1 moved those out;
 * the directory now holds only the external connectors), said nothing about the
 * connector registry or the `/health` connectors block, and listed
 * `integrations/` with only `kolega-code/` — leaving the external host-recovery
 * sidecar `integrations/offline-reconnect/` unlabelled and easy to mistake for
 * Katra's own skill system. This suite pins the Phase 5 wording to the code and
 * tree: every claimed path must exist (or stay deleted, for the moved modules),
 * the stale line must stay gone, and the tool-count mentions must keep the
 * exact shapes `mcp-tool-surface-docs.test.ts` sweeps.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARCHITECTURE = readFileSync(new URL('../../../docs/ARCHITECTURE.md', import.meta.url), 'utf8');

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const repo = (...parts: string[]): string => join(REPO_ROOT, ...parts);

describe('ARCHITECTURE.md — Phase 5 connectors and external sidecars', () => {
  it('names the connectors, the boundary facade and the cross-references', () => {
    const required = [
      '### Connectors and external sidecars (Phase 5)',
      'connector-registry',
      'agmt-affect-client',
      'vaultHttp',
      'offline-reconnect',
      'EXTERNAL host-recovery sidecar',
      'server/src/skills',
      'connectors: { total, healthy, disabled, unhealthy }',
      'graph-routes-service',
      'entity-resolver',
      'knowledge-graph-factory',
      'compaction-queue-service',
      'personality-',
    ];
    for (const token of required) {
      expect(ARCHITECTURE, `ARCHITECTURE.md must mention ${token}`).toContain(token);
    }
  });

  it('labels services/integration as external connectors only and drops the stale line', () => {
    expect(ARCHITECTURE).toContain(
      '# external connectors only: agmt-affect-client.ts,',
    );
    expect(ARCHITECTURE).not.toContain('# personality, pubsub, tenant, knowledge-graph factory');
  });

  it('labels integrations/offline-reconnect as an external sidecar and keeps kolega-code', () => {
    expect(ARCHITECTURE).toContain('kolega-code/');
    expect(ARCHITECTURE).toMatch(
      /offline-reconnect\/\s+# EXTERNAL host-recovery sidecar \(not Katra's skill system\)/,
    );
  });

  it('places the vault capability and drivers in services/integration/vault and keeps kernel/vault primitives', () => {
    expect(ARCHITECTURE).toContain('services/integration/vault/capability.ts');
    expect(ARCHITECTURE).toContain('services/integration/vault/drivers/');
    expect(ARCHITECTURE).toContain(
      'kernel/vault/` keeps only the dependency-free vault primitives',
    );
    expect(ARCHITECTURE).not.toContain('kernel/vault/drivers/');
  });
});

describe('architecture-docs-phase5 — tool-count mentions keep the swept shapes exact', () => {
  it('ARCHITECTURE.md has exactly the four expected shapes, all stating 110', () => {
    const shapes: Array<{ label: string; pattern: RegExp; expected: number }> = [
      { label: '**N registered tools**', pattern: /\*\*(\d+) registered tools\*\*/g, expected: 2 },
      { label: '### MCP Tools (N,', pattern: /MCP Tools \((\d+),/g, expected: 1 },
      { label: '(N tools,', pattern: /\((\d+) tools,/g, expected: 1 },
      { label: '(N tools)', pattern: /\((\d+) tools\)/g, expected: 1 },
    ];
    for (const shape of shapes) {
      const stated = [...ARCHITECTURE.matchAll(shape.pattern)].map((match) => Number(match[1]));
      expect(stated, `${shape.label} mentions`).toHaveLength(shape.expected);
      for (const value of stated) expect(value, shape.label).toBe(110);
    }
    expect(ARCHITECTURE.match(/### MCP Tools \(110,/g) ?? []).toHaveLength(1);
  });
});

describe('architecture-docs-phase5 — the repo tree facts stated are real', () => {
  it('every path the doc places in Phase 5 exists on disk', () => {
    const present = [
      repo('server/src/services/integration/agmt-affect-client.ts'),
      repo('server/src/services/integration/connector-registry.ts'),
      repo('server/src/services/integration/vault/capability.ts'),
      repo('server/src/services/integration/vault/drivers/index.ts'),
      repo('server/src/services/integration/vault/drivers/agentmail.ts'),
      repo('server/src/services/memory/entity-resolver.ts'),
      repo('server/src/services/memory/knowledge-graph-factory.ts'),
      repo('server/src/services/memory/compaction-queue-service.ts'),
      repo('server/src/services/orchestration/graph-routes-service.ts'),
      repo('server/src/kernel/vault/store.ts'),
      repo('server/src/kernel/vault/crypto.ts'),
      repo('server/src/kernel/vault/denylist.ts'),
      repo('server/src/kernel/vault/auth.ts'),
      repo('server/src/kernel/vault/totp.ts'),
      repo('integrations/offline-reconnect'),
      repo('server/src/skills'),
    ];
    for (const path of present) expect(existsSync(path), path).toBe(true);
  });

  it('the moved modules and deleted shims are gone from services/integration', () => {
    const gone = [
      repo('server/src/services/integration/entity-resolver.ts'),
      repo('server/src/services/integration/personality-config-service.ts'),
    ];
    for (const path of gone) expect(existsSync(path), path).toBe(false);
  });

  it('the vault capability and drivers are gone from kernel/vault', () => {
    const gone = [
      repo('server/src/kernel/vault/capability.ts'),
      repo('server/src/kernel/vault/drivers/index.ts'),
      repo('server/src/kernel/vault/drivers/agentmail.ts'),
    ];
    for (const path of gone) expect(existsSync(path), path).toBe(false);
  });
});
