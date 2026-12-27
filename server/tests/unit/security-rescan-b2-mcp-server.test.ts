/**
 * Security rescan regressions — MCP HTTP server:
 *  - validateAuth fails closed when no key is configured (non-loopback denied)
 *  - loopback local-dev path still works
 *  - the presented key is read from headers only (?token= is retired)
 *  - validateAdminAuth has no query-string token parameter
 *  - the default bind host is loopback (127.0.0.1), matching the REST default
 *  - transport registry is bounded (idle TTL + size cap) and evicts/ closes
 *  - temporal_search RegExp carries the justified nosemgrep suppression
 *  - bootstrap failure is not swallowed
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const holder = vi.hoisted(() => ({ db: null as any }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => holder.db,
  is_database_connected: () => holder.db !== null,
  connect_to_mongodb: async () => {},
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

import {
  DEFAULT_MCP_HOST,
  MAX_MCP_TRANSPORTS,
  MCP_TRANSPORT_IDLE_TTL_MS,
  getMcpHost,
  pruneTransportRegistry,
  validateAuth,
} from '../../src/mcp-server.js';
import {
  clearClientKeyIdentities,
  hashApiKey,
  registerClientKeyIdentity,
} from '../../src/utils/api-key-manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');

const ENV_NAMES = ['MCP_API_KEY', 'ADMIN_API_KEY', 'KATRA_API_KEY', 'BACKUP_MCP_KEYS', 'MCP_HOST'];

beforeEach(() => {
  holder.db = null;
  clearClientKeyIdentities();
  for (const name of ENV_NAMES) delete process.env[name];
});

afterEach(() => {
  clearClientKeyIdentities();
  for (const name of ENV_NAMES) delete process.env[name];
  vi.restoreAllMocks();
});

function fakeRequest(remoteAddress: string, headers: Record<string, string> = {}, url = '/mcp') {
  return {
    socket: { remoteAddress },
    headers,
    url,
  } as any;
}

describe('MCP authentication — fail closed', () => {
  it('denies a non-loopback request when no key is configured', async () => {
    const result = await validateAuth(fakeRequest('203.0.113.10'));
    expect(result).toBe(false);
  });

  it('still allows loopback local-dev callers when no key is configured', async () => {
    const result = await validateAuth(fakeRequest('127.0.0.1'));
    expect(result).toBe(true);
  });

  it('does not short-circuit to true when isMcpAuthConfigured is false', () => {
    expect(mcpServerSource).not.toContain('if (!isMcpAuthConfigured()) return true;');
    expect(mcpServerSource).toContain('Fail closed: an unconfigured auth state must never admit remote callers.');
  });

  it('does not swallow a bootstrap failure', () => {
    expect(mcpServerSource).not.toContain('Bootstrap failed — service limited');
    expect(mcpServerSource).toContain('refusing to start MCP server');
    expect(mcpServerSource).toMatch(/Bootstrap failed[^]*throw e;/);
  });
});

describe('MCP authentication — header-only key carrier', () => {
  it('accepts a mapped key in the header and rejects it in the query string', async () => {
    const key = 'katra-rescan-mapped-key';
    registerClientKeyIdentity(hashApiKey(key), 'agent-a');

    expect(await validateAuth(fakeRequest('203.0.113.10', { 'x-mcp-auth': key }))).toBe(true);
    expect(
      await validateAuth(fakeRequest('203.0.113.10', {}, `/mcp?token=${encodeURIComponent(key)}`)),
    ).toBe(false);
  });

  it('never passes the request URL to the identity/key extractors', () => {
    expect(mcpServerSource).not.toMatch(/resolveCallerIdentity\(\{[^}]*url:/);
    expect(mcpServerSource).not.toMatch(/extractPresentedKey\([^)]*url/);
    expect(mcpServerSource).not.toMatch(/validateAdminAuth\([^)]*token/);
  });
});

describe('MCP HTTP bind default', () => {
  it('defaults to loopback, not 0.0.0.0', () => {
    expect(DEFAULT_MCP_HOST).toBe('127.0.0.1');
    expect(getMcpHost()).toBe('127.0.0.1');
  });

  it('honours an explicit MCP_HOST opt-in', () => {
    process.env.MCP_HOST = '0.0.0.0';
    expect(getMcpHost()).toBe('0.0.0.0');
  });

  it('has no remaining 0.0.0.0 fallback in getMcpHost', () => {
    expect(mcpServerSource).not.toMatch(/process\.env\.MCP_HOST \|\| '0\.0\.0\.0'/);
    expect(mcpServerSource).not.toMatch(/process\.argv\[process\.argv\.indexOf\('--host'\) \+ 1\] \|\| '0\.0\.0\.0'/);
  });
});

describe('MCP transport registry is bounded', () => {
  it('exposes sane cap and TTL constants', () => {
    expect(MAX_MCP_TRANSPORTS).toBeGreaterThan(0);
    expect(MAX_MCP_TRANSPORTS).toBeLessThanOrEqual(1024);
    expect(MCP_TRANSPORT_IDLE_TTL_MS).toBeGreaterThan(0);
  });

  it('evicts idle entries past the TTL and closes them', () => {
    const close = vi.fn(async () => {});
    const registry = new Map<string, { transport: { close: () => Promise<void> }; lastActivity: number }>([
      ['idle', { transport: { close }, lastActivity: 1_000 }],
      ['fresh', { transport: { close: vi.fn(async () => {}) }, lastActivity: 9_000 }],
    ]);
    const evicted = pruneTransportRegistry(registry, 10_000, { idleTtlMs: 5_000, maxEntries: 10 });
    expect(evicted).toEqual(['idle']);
    expect(registry.has('idle')).toBe(false);
    expect(registry.has('fresh')).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('evicts the oldest entries when over the size cap', () => {
    const registry = new Map<string, { transport: { close: () => Promise<void> }; lastActivity: number }>();
    for (let i = 0; i < 5; i++) {
      registry.set(`s${i}`, { transport: { close: async () => {} }, lastActivity: 100 + i });
    }
    const evicted = pruneTransportRegistry(registry, 1_000, { idleTtlMs: 10_000, maxEntries: 3 });
    expect(evicted.sort()).toEqual(['s0', 's1']);
    expect([...registry.keys()].sort()).toEqual(['s2', 's3', 's4']);
  });

  it('wires a periodic reaper and per-request pruning', () => {
    expect(mcpServerSource).toContain('transportReaper = setInterval');
    expect(mcpServerSource).toContain('transportReaper.unref?.()');
    expect(mcpServerSource).toContain('pruneTransportRegistry(transports, Date.now())');
    expect(mcpServerSource).toContain('await cleanupNewTransport()');
  });
});

describe('temporal_search RegExp suppression', () => {
  it('carries an evidence-backed nosemgrep on the dynamic RegExp line', () => {
    const line = mcpServerSource.split('\n').find((l) => l.includes("new RegExp(escapedTerms.join('|'), 'i')"));
    expect(line).toBeTruthy();
    expect(line).toContain('nosemgrep');
    expect(line).toMatch(/escape_regex/);
    expect(line).toMatch(/capped at 20/);
  });
});
