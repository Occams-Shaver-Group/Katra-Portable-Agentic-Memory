/**
 * F5.2 — connector registry + health.
 *
 * The registry lists the AGMT external MCP connector and every registered
 * vault secret-service driver (the AgentMail driver is registered on import),
 * health-checks each without throwing, and exposes counts for `GET /health`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  listConnectors,
  checkConnectorHealth,
  getConnectorHealthSummary,
} from '../../src/services/integration/connector-registry.js';
import { getDriver } from '../../src/services/integration/vault/drivers/index.js';

const ENV_KEYS = [
  'KATRA_AFFECT_ENABLED',
  'AGMT_AFFECT_URL',
  'AGMT_AFFECT_LANE',
  'AGMT_AFFECT_TOKEN',
  'AGMT_AFFECT_TIMEOUT_MS',
] as const;

const savedEnv: Record<string, string | undefined> = {};
const NOW = 1_700_000_000_000;
const NOW_ISO = new Date(NOW).toISOString();

const here = dirname(fileURLToPath(import.meta.url));
const healthServiceSource = readFileSync(
  join(here, '../../src/services/orchestration/health-routes-service.ts'),
  'utf8',
);

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const previous = savedEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetchJson(payload: unknown) {
  const fn = vi.fn(async () => ({
    text: async () => JSON.stringify(payload),
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('listConnectors', () => {
  it('lists the AGMT connector and the AgentMail vault driver, sorted by id', () => {
    const connectors = listConnectors();

    expect(connectors.map((c) => c.id)).toEqual(['agmt-affect', 'vault:agentmail']);
    expect(connectors.map((c) => c.kind)).toEqual(['external-mcp', 'secret-driver']);
    expect(connectors[1]).toEqual({
      id: 'vault:agentmail',
      kind: 'secret-driver',
      description: 'Vault capability driver — agentmail',
      enabled: true,
      target: null,
    });
    // Importing the registry registered the AgentMail driver at boot.
    expect(getDriver('agentmail')).toBeDefined();
  });

  it('follows KATRA_AFFECT_ENABLED / AGMT_AFFECT_URL for enabled and target', () => {
    const disabled = listConnectors().find((c) => c.id === 'agmt-affect')!;
    expect(disabled.enabled).toBe(false);
    expect(disabled.target).toBeNull();

    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.AGMT_AFFECT_URL = 'http://agmt.local:9110/';
    const enabled = listConnectors().find((c) => c.id === 'agmt-affect')!;
    expect(enabled.enabled).toBe(true);
    expect(enabled.target).toBe('http://agmt.local:9110');
  });
});

describe('checkConnectorHealth — default env (disabled)', () => {
  it('reports the AGMT connector disabled without a network call and the vault driver healthy', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const summary = await checkConnectorHealth({ now: NOW });

    expect(summary.total).toBe(2);
    expect(summary.healthy).toBe(1);
    expect(summary.disabled).toBe(1);
    expect(summary.unhealthy).toBe(0);
    expect(summary.items.map((i) => i.id)).toEqual(['agmt-affect', 'vault:agentmail']);

    const agmt = summary.items.find((i) => i.id === 'agmt-affect')!;
    expect(agmt).toMatchObject({
      status: 'disabled',
      detail: 'KATRA_AFFECT_ENABLED is off',
      latency_ms: null,
      checked_at: NOW_ISO,
    });

    const vault = summary.items.find((i) => i.id === 'vault:agentmail')!;
    expect(vault).toMatchObject({
      status: 'healthy',
      detail: 'driver registered',
      latency_ms: 0,
      checked_at: NOW_ISO,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('checkConnectorHealth — enabled AGMT connector', () => {
  it('reports healthy when the lane stats call succeeds', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    process.env.AGMT_AFFECT_URL = 'http://agmt.local:9110/';
    const fetchSpy = stubFetchJson({
      result: { structuredContent: { ok: true, stats: { rows: 1 } } },
    });

    const summary = await checkConnectorHealth({ now: NOW });

    expect(summary.total).toBe(2);
    expect(summary.healthy).toBe(2);
    expect(summary.disabled).toBe(0);
    expect(summary.unhealthy).toBe(0);

    const agmt = summary.items.find((i) => i.id === 'agmt-affect')!;
    expect(agmt.status).toBe('healthy');
    expect(agmt.detail).toBeNull();
    expect(typeof agmt.latency_ms).toBe('number');
    expect(agmt.checked_at).toBe(NOW_ISO);
    expect(agmt.enabled).toBe(true);
    expect(agmt.target).toBe('http://agmt.local:9110');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://agmt.local:9110/mcp');
    expect(String(init.body)).toContain('agmt_affect_stats');
  });

  it('reports unhealthy with the failure code when the lane is unreachable', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }));

    const summary = await checkConnectorHealth({ now: NOW });

    expect(summary.total).toBe(2);
    expect(summary.healthy).toBe(1);
    expect(summary.disabled).toBe(0);
    expect(summary.unhealthy).toBe(1);

    const agmt = summary.items.find((i) => i.id === 'agmt-affect')!;
    expect(agmt.status).toBe('unhealthy');
    expect(typeof agmt.detail).toBe('string');
    expect(agmt.detail!.length).toBeGreaterThan(0);
    expect(typeof agmt.latency_ms).toBe('number');
    expect(agmt.checked_at).toBe(NOW_ISO);

    const vault = summary.items.find((i) => i.id === 'vault:agentmail')!;
    expect(vault.status).toBe('healthy');
  });
});

describe('getConnectorHealthSummary', () => {
  it('returns the same counts as checkConnectorHealth', async () => {
    process.env.KATRA_AFFECT_ENABLED = '1';
    stubFetchJson({ result: { structuredContent: { ok: true, stats: { rows: 1 } } } });

    const summary = await checkConnectorHealth({ now: NOW });
    const counts = await getConnectorHealthSummary();

    expect(counts).toEqual({
      total: summary.total,
      healthy: summary.healthy,
      disabled: summary.disabled,
      unhealthy: summary.unhealthy,
    });
    expect(counts).toEqual({ total: 2, healthy: 2, disabled: 0, unhealthy: 0 });
    expect('items' in counts).toBe(false);
  });
});

describe('GET /health wiring', () => {
  it('getHealthReport embeds the connector health counts', () => {
    expect(healthServiceSource).toContain(
      "import { getConnectorHealthSummary } from '../integration/connector-registry.js'",
    );
    expect(healthServiceSource).toContain('connectors: await getConnectorHealthSummary()');
  });
});
