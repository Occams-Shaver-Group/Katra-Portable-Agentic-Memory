/**
 * F2.22: shared per-route Katra auth middleware tests.
 *
 * Covers:
 *  - source assertions: the middleware delegates key validation and
 *    resolved-caller fallback to the kernel/caller-auth helpers, and the four
 *    routes mount createKatraAuthMiddleware instead of hand-rolling auth;
 *  - behaviour: Bearer/raw/query token extraction, allowQueryToken,
 *    acceptResolvedCaller + runWithCaller, requireBearer, unauthorizedMessage
 *    and onReject.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const VALID_KEY = 'katra-valid-middleware-test-key';
const RESOLVED_CALLER = { user_id: 'agent-a', trusted: false };

const mocks = vi.hoisted(() => ({
  validateKatraKey: vi.fn((token: string) => token === 'katra-valid-middleware-test-key'),
  resolveCallerFromHono: vi.fn(async (_c: unknown): Promise<any> => null),
  runWithCaller: vi.fn((identity: any, fn: () => any) => fn()),
}));

vi.mock('../../src/kernel/auth/api-key-manager.js', () => ({
  validateKatraKey: mocks.validateKatraKey,
}));

vi.mock('../../src/kernel/auth/caller-identity.js', () => ({
  runWithCaller: mocks.runWithCaller,
}));

vi.mock('../../src/middleware/caller-auth.js', () => ({
  resolveCallerFromHono: mocks.resolveCallerFromHono,
}));

import { Hono } from 'hono';
import {
  createKatraAuthMiddleware,
  type KatraAuthOptions,
} from '../../src/middleware/katra-auth.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const middlewareSource = readSource('src/middleware/katra-auth.ts');
const routeSources: Record<string, string> = {
  'memory-routes.ts': readSource('src/routes/memory-routes.ts'),
  'reflection-routes.ts': readSource('src/routes/reflection-routes.ts'),
  'asset-routes.ts': readSource('src/routes/asset-routes.ts'),
  'tenant-routes.ts': readSource('src/routes/tenant-routes.ts'),
};

function createApp(options?: KatraAuthOptions) {
  const app = new Hono();
  app.use('*', createKatraAuthMiddleware(options));
  app.get('/protected', (c) => c.json({ ok: true }));
  return app;
}

const requestProtected = (
  app: Hono,
  init: { headers?: Record<string, string>; path?: string } = {},
) => app.request(`http://localhost${init.path ?? '/protected'}`, { headers: init.headers });

describe('source assertions — shared katra auth middleware (F2.22)', () => {
  it('middleware validates the key, falls back to the resolved caller and runs inside runWithCaller', () => {
    expect(middlewareSource).toContain('validateKatraKey(tokenToValidate)');
    expect(middlewareSource).toContain('resolveCallerFromHono(c)');
    expect(middlewareSource).toContain('runWithCaller(caller, () => next())');
  });

  it('the four routes mount createKatraAuthMiddleware and no longer hand-roll validateKatraKey auth', () => {
    for (const [name, source] of Object.entries(routeSources)) {
      expect(source, name).toContain('createKatraAuthMiddleware(');
      expect(source, name).not.toContain('validateKatraKey');
      expect(source, name).not.toMatch(/async\s*\(c,\s*next\)\s*=>[\s\S]*validateKatraKey/);
    }
    expect(routeSources['memory-routes.ts']).toContain(
      "router.use('*', createKatraAuthMiddleware());",
    );
    expect(routeSources['reflection-routes.ts']).toContain(
      "router.use('*', createKatraAuthMiddleware());",
    );
    expect(routeSources['asset-routes.ts']).toContain(
      "router.use('*', createKatraAuthMiddleware({ acceptResolvedCaller: false }));",
    );
    expect(routeSources['tenant-routes.ts']).toContain('requireBearer: true');
    expect(routeSources['tenant-routes.ts']).toContain('acceptResolvedCaller: false');
    expect(routeSources['tenant-routes.ts']).toContain(
      "unauthorizedMessage: 'Admin API key required'",
    );
  });
});

describe('createKatraAuthMiddleware — behaviour', () => {
  beforeEach(() => {
    mocks.validateKatraKey.mockClear();
    mocks.resolveCallerFromHono.mockReset();
    mocks.resolveCallerFromHono.mockResolvedValue(null);
    mocks.runWithCaller.mockClear();
  });

  it('accepts a valid key via Authorization: Bearer and runs next', async () => {
    const res = await requestProtected(createApp(), {
      headers: { Authorization: `Bearer ${VALID_KEY}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.validateKatraKey).toHaveBeenCalledWith(VALID_KEY);
    expect(mocks.resolveCallerFromHono).not.toHaveBeenCalled();
    expect(mocks.runWithCaller).not.toHaveBeenCalled();
  });

  it('accepts a valid raw Authorization header and a ?token= query token by default', async () => {
    const raw = await requestProtected(createApp(), {
      headers: { Authorization: VALID_KEY },
    });
    expect(raw.status).toBe(200);
    expect(mocks.validateKatraKey).toHaveBeenCalledWith(VALID_KEY);

    mocks.validateKatraKey.mockClear();
    const query = await requestProtected(createApp(), {
      path: `/protected?token=${VALID_KEY}`,
    });
    expect(query.status).toBe(200);
    expect(await query.json()).toEqual({ ok: true });
    expect(mocks.validateKatraKey).toHaveBeenCalledWith(VALID_KEY);
  });

  it('allowQueryToken: false rejects the query token while a header token still works', async () => {
    const query = await requestProtected(createApp({ allowQueryToken: false }), {
      path: `/protected?token=${VALID_KEY}`,
    });
    expect(query.status).toBe(401);
    expect(await query.json()).toEqual({
      error: 'Unauthorized',
      message: 'API key required',
    });
    expect(mocks.validateKatraKey).toHaveBeenCalledWith('');

    const header = await requestProtected(createApp({ allowQueryToken: false }), {
      headers: { Authorization: `Bearer ${VALID_KEY}` },
    });
    expect(header.status).toBe(200);
  });

  it('invalid key with no resolved caller returns the default 401 body', async () => {
    const res = await requestProtected(createApp(), {
      headers: { Authorization: 'Bearer not-a-valid-key' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'Unauthorized',
      message: 'API key required',
    });
    expect(mocks.validateKatraKey).toHaveBeenCalledWith('not-a-valid-key');
    expect(mocks.resolveCallerFromHono).toHaveBeenCalledTimes(1);
    expect(mocks.runWithCaller).not.toHaveBeenCalled();
  });

  it('accepts a resolved caller by default and runs next inside runWithCaller', async () => {
    mocks.resolveCallerFromHono.mockResolvedValueOnce(RESOLVED_CALLER);

    const res = await requestProtected(createApp(), {
      headers: { Authorization: 'Bearer key-mapped-in-client-keys' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(mocks.runWithCaller).toHaveBeenCalledTimes(1);
    expect(mocks.runWithCaller.mock.calls[0][0]).toEqual(RESOLVED_CALLER);
    expect(typeof mocks.runWithCaller.mock.calls[0][1]).toBe('function');
  });

  it('acceptResolvedCaller: false rejects without invoking resolveCallerFromHono', async () => {
    const res = await requestProtected(createApp({ acceptResolvedCaller: false }), {
      headers: { Authorization: 'Bearer key-mapped-in-client-keys' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'Unauthorized',
      message: 'API key required',
    });
    expect(mocks.resolveCallerFromHono).not.toHaveBeenCalled();
    expect(mocks.runWithCaller).not.toHaveBeenCalled();
  });

  it('requireBearer: true rejects non-Bearer headers and query tokens but accepts Bearer', async () => {
    const app = createApp({ requireBearer: true, acceptResolvedCaller: false });

    const raw = await requestProtected(app, {
      headers: { Authorization: VALID_KEY },
    });
    expect(raw.status).toBe(401);

    const query = await requestProtected(app, {
      path: `/protected?token=${VALID_KEY}`,
    });
    expect(query.status).toBe(401);

    const lower = await requestProtected(app, {
      headers: { Authorization: `bearer ${VALID_KEY}` },
    });
    expect(lower.status).toBe(200);

    mocks.validateKatraKey.mockClear();
    const bearer = await requestProtected(app, {
      headers: { Authorization: `Bearer ${VALID_KEY}` },
    });
    expect(bearer.status).toBe(200);
    expect(mocks.validateKatraKey).toHaveBeenCalledWith(VALID_KEY);
    expect(mocks.resolveCallerFromHono).not.toHaveBeenCalled();
  });

  it('uses a custom unauthorizedMessage and invokes onReject on rejection', async () => {
    const onReject = vi.fn();
    const app = createApp({
      requireBearer: true,
      acceptResolvedCaller: false,
      unauthorizedMessage: 'Admin API key required',
      onReject,
    });

    const res = await requestProtected(app, {
      headers: { Authorization: 'Bearer wrong-admin-key' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'Unauthorized',
      message: 'Admin API key required',
    });
    expect(onReject).toHaveBeenCalledTimes(1);
    const rejectedContext = onReject.mock.calls[0][0] as { req: { method: string; path: string } };
    expect(rejectedContext.req.method).toBe('GET');
    expect(rejectedContext.req.path).toBe('/protected');
  });

  it('does not invoke onReject when the request is accepted', async () => {
    const onReject = vi.fn();
    const res = await requestProtected(
      createApp({ unauthorizedMessage: 'Admin API key required', onReject }),
      { headers: { Authorization: `Bearer ${VALID_KEY}` } },
    );
    expect(res.status).toBe(200);
    expect(onReject).not.toHaveBeenCalled();
  });
});
