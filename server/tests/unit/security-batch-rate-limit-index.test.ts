/**
 * Security tests: rate-limit identity must come from the socket unless a
 * trusted proxy is explicitly configured; server bind/CORS defaults.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

const redisMock = vi.hoisted(() => ({ keys: [] as string[] }));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => ({
    eval: async (_script: string, opts: { keys: string[] }) => {
      redisMock.keys.push(opts.keys[0]);
      return 1;
    },
    get: async () => null,
  }),
  is_redis_healthy: async () => true,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: true }),
}));

import { create_rate_limiter } from '../../src/middleware/rate-limit.js';

function makeApp() {
  const app = new Hono();
  app.use(
    '*',
    create_rate_limiter({ keyPrefix: 'rl-security', max: 100, windowMs: 60_000 }),
  );
  app.get('/ping', (c) => c.json({ ok: true }));
  return app;
}

function socketEnv(remoteAddress: string) {
  return { incoming: { socket: { remoteAddress } } };
}

beforeEach(() => {
  redisMock.keys.length = 0;
  delete process.env.KATRA_TRUST_PROXY;
  delete process.env.TRUST_PROXY;
});

afterEach(() => {
  delete process.env.KATRA_TRUST_PROXY;
  delete process.env.TRUST_PROXY;
});

describe('rate limit identity — socket address, not spoofable headers', () => {
  it('ignores X-Forwarded-For / CF-Connecting-IP / X-Real-IP by default', async () => {
    const app = makeApp();

    const res = await app.request(
      'http://localhost/ping',
      {
        headers: {
          'X-Forwarded-For': '198.51.100.1',
          'CF-Connecting-IP': '198.51.100.2',
          'X-Real-IP': '198.51.100.3',
        },
      },
      socketEnv('203.0.113.10'),
    );
    expect(res.status).toBe(200);
    expect(redisMock.keys).toHaveLength(1);
    expect(redisMock.keys[0]).toContain(':ip:203.0.113.10:');
    expect(redisMock.keys[0]).not.toContain('198.51.100');

    // A different spoofed header set from the same socket lands in the SAME bucket.
    await app.request(
      'http://localhost/ping',
      { headers: { 'X-Forwarded-For': '203.0.113.99' } },
      socketEnv('203.0.113.10'),
    );
    const firstIdentity = redisMock.keys[0].split(':').slice(0, 4).join(':');
    const secondIdentity = redisMock.keys[1].split(':').slice(0, 4).join(':');
    expect(secondIdentity).toBe(firstIdentity);

    // A different socket lands in a different bucket.
    await app.request('http://localhost/ping', {}, socketEnv('198.51.100.20'));
    expect(redisMock.keys[2]).toContain(':ip:198.51.100.20:');
    expect(redisMock.keys[2].split(':').slice(0, 4).join(':')).not.toBe(firstIdentity);
  });

  it('normalizes IPv4-mapped IPv6 socket addresses', async () => {
    const app = makeApp();
    await app.request('http://localhost/ping', {}, socketEnv('::ffff:203.0.113.10'));
    expect(redisMock.keys[0]).toContain(':ip:203.0.113.10:');
  });

  it('honors forwarding headers only when a trusted proxy is explicitly configured', async () => {
    process.env.KATRA_TRUST_PROXY = 'true';
    const app = makeApp();
    const res = await app.request(
      'http://localhost/ping',
      { headers: { 'CF-Connecting-IP': '198.51.100.99' } },
      socketEnv('203.0.113.10'),
    );
    expect(res.status).toBe(200);
    expect(redisMock.keys[0]).toContain(':ip:198.51.100.99:');
  });
});

describe('server defaults — loopback bind and restricted CORS', () => {
  const indexSource = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');

  it('binds to loopback by default unless HOST is explicitly configured', () => {
    expect(indexSource).toContain("const HOST = process.env.HOST || '127.0.0.1';");
  });

  it('does not use a wildcard CORS origin', () => {
    expect(indexSource).not.toMatch(/origin:\s*['"]\*['"]/);
    expect(indexSource).toContain('resolveCorsOrigin');
    expect(indexSource).toContain('KATRA_CORS_ORIGINS');
    expect(indexSource).toContain("'X-MCP-Auth'");
  });
});
