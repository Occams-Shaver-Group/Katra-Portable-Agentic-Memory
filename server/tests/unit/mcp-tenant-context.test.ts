/**
 * Unit tests: MCP HTTP tenant context parity with REST (F2.2)
 *
 * In multi-tenant mode, MCP HTTP requests must resolve the tenant from the
 * presented API key and run inside the same runWithTenant ALS context as the
 * REST `/api/*` middleware. Single-tenant mode and the admin-key path are
 * unchanged (no tenant context). The real ALS (runWithTenant/getTenantContext)
 * and the real extractPresentedKey are exercised; only isMultiTenant's env
 * switch, resolveTenant and validateKatraKey are controlled.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

vi.mock('../../src/kernel/tenant/tenant-service.js', () => ({
  resolveTenant: vi.fn(),
}));

vi.mock('../../src/kernel/auth/api-key-manager.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    validateKatraKey: vi.fn(() => false),
  };
});

import { resolveMcpTenant, withMcpTenant, type McpTenantContext } from '../../src/middleware/mcp-tenant.js';
import { getTenantContext } from '../../src/kernel/tenant/tenant-context.js';
import * as tenantService from '../../src/kernel/tenant/tenant-service.js';
import * as apiKeyManager from '../../src/kernel/auth/api-key-manager.js';

const resolveTenantMock = vi.mocked(tenantService.resolveTenant);
const validateKatraKeyMock = vi.mocked(apiKeyManager.validateKatraKey);

const ADMIN_KEY = 'katra-admin-mcp-tenant-test-key';
const TENANT_KEY = 'katra_tenant_mcp_tenant_test_key';

const TENANT_ROW = {
  tenant_id: 'tnt_abc123',
  name: 'Acme',
  email: 'ops@acme.example',
  api_key_hash: 'hash',
  api_key_prefix: 'katra_tenan',
  database_name: 'katra_tnt_abc123',
  plan: 'pro' as const,
  active: true,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  settings: { max_collections: 50, max_storage_mb: 1024, max_users: 10 },
  usage: { storage_bytes: 0, event_count: 0, last_active: null },
};

const TENANT_CONTEXT: McpTenantContext = {
  tenant_id: 'tnt_abc123',
  database_name: 'katra_tnt_abc123',
  plan: 'pro',
};

const savedMultiTenant = process.env.MULTI_TENANT;

beforeEach(() => {
  resolveTenantMock.mockReset();
  validateKatraKeyMock.mockReset();
  validateKatraKeyMock.mockReturnValue(false);
  delete process.env.MULTI_TENANT;
});

afterEach(() => {
  if (savedMultiTenant === undefined) delete process.env.MULTI_TENANT;
  else process.env.MULTI_TENANT = savedMultiTenant;
});

describe('resolveMcpTenant / withMcpTenant — single-tenant mode', () => {
  it('resolveMcpTenant returns ok with no tenant and touches no key/tenant lookup', async () => {
    const result = await resolveMcpTenant({ headers: {} });
    expect(result).toEqual({ ok: true, tenant: null });
    expect(validateKatraKeyMock).not.toHaveBeenCalled();
    expect(resolveTenantMock).not.toHaveBeenCalled();
  });

  it('withMcpTenant runs fn without tenant context', async () => {
    let observed: ReturnType<typeof getTenantContext> = { tenant_id: 'sentinel', database_name: 'x', plan: 'free' };
    const result = await withMcpTenant({ headers: {} }, async () => {
      observed = getTenantContext();
      return 'done';
    });
    expect(result).toEqual({ ok: true, result: 'done' });
    expect(observed).toBeUndefined();
  });
});

describe('resolveMcpTenant / withMcpTenant — multi-tenant mode', () => {
  beforeEach(() => {
    process.env.MULTI_TENANT = 'true';
  });

  it('admin KATRA key resolves ok with no tenant and fn runs without tenant context', async () => {
    validateKatraKeyMock.mockImplementation((token: string) => token === ADMIN_KEY);

    const req = { headers: { authorization: `Bearer ${ADMIN_KEY}` } };
    await expect(resolveMcpTenant(req)).resolves.toEqual({ ok: true, tenant: null });

    let observed: ReturnType<typeof getTenantContext> = { tenant_id: 'sentinel', database_name: 'x', plan: 'free' };
    const result = await withMcpTenant(req, async () => {
      observed = getTenantContext();
      return 'admin-ran';
    });
    expect(result).toEqual({ ok: true, result: 'admin-ran' });
    expect(observed).toBeUndefined();
    expect(resolveTenantMock).not.toHaveBeenCalled();
  });

  it('valid tenant key resolves the tenant fields and withMcpTenant exposes them via the real ALS', async () => {
    resolveTenantMock.mockResolvedValue(TENANT_ROW as never);

    const req = { headers: { 'x-mcp-auth': TENANT_KEY } };
    const resolution = await resolveMcpTenant(req);
    expect(resolution).toEqual({ ok: true, tenant: TENANT_CONTEXT });
    expect(resolveTenantMock).toHaveBeenCalledWith(TENANT_KEY);

    let observed: ReturnType<typeof getTenantContext>;
    const result = await withMcpTenant(req, async () => {
      observed = getTenantContext();
      // Async boundary must preserve the tenant context.
      await Promise.resolve();
      expect(getTenantContext()).toEqual(TENANT_CONTEXT);
      return 42;
    });
    expect(result).toEqual({ ok: true, result: 42 });
    expect(observed!).toEqual(TENANT_CONTEXT);
    // ALS scope is exited after withMcpTenant returns.
    expect(getTenantContext()).toBeUndefined();
  });

  it('Authorization: Bearer tenant key is accepted as a carrier', async () => {
    resolveTenantMock.mockResolvedValue(TENANT_ROW as never);
    const result = await resolveMcpTenant({ headers: { authorization: `Bearer ${TENANT_KEY}` } });
    expect(result).toEqual({ ok: true, tenant: TENANT_CONTEXT });
    expect(resolveTenantMock).toHaveBeenCalledWith(TENANT_KEY);
  });

  it('missing key is rejected with API key required', async () => {
    await expect(resolveMcpTenant({ headers: {} })).resolves.toEqual({
      ok: false,
      reason: 'API key required',
    });
    expect(resolveTenantMock).not.toHaveBeenCalled();
  });

  it('query-string token is not accepted (no API key in URLs)', async () => {
    await expect(
      resolveMcpTenant({ headers: {}, url: `/mcp?token=${encodeURIComponent(ADMIN_KEY)}` }),
    ).resolves.toEqual({ ok: false, reason: 'API key required' });
    expect(validateKatraKeyMock).not.toHaveBeenCalled();
  });

  it('unknown tenant key is rejected with Invalid API key', async () => {
    resolveTenantMock.mockResolvedValue(null);
    await expect(
      resolveMcpTenant({ headers: { authorization: 'Bearer not-a-real-key' } }),
    ).resolves.toEqual({ ok: false, reason: 'Invalid API key' });
    expect(validateKatraKeyMock).toHaveBeenCalledWith('not-a-real-key');
    expect(resolveTenantMock).toHaveBeenCalledWith('not-a-real-key');
  });

  it('withMcpTenant does not call fn when resolution fails (missing or invalid key)', async () => {
    const missingFn = vi.fn(async () => 'never');
    const missing = await withMcpTenant({ headers: {} }, missingFn);
    expect(missing).toEqual({ ok: false, reason: 'API key required' });
    expect(missingFn).not.toHaveBeenCalled();

    resolveTenantMock.mockResolvedValue(null);
    const invalidFn = vi.fn(async () => 'never');
    const invalid = await withMcpTenant({ headers: { authorization: 'Bearer nope' } }, invalidFn);
    expect(invalid).toEqual({ ok: false, reason: 'Invalid API key' });
    expect(invalidFn).not.toHaveBeenCalled();
  });
});

describe('mcp-server.ts wiring', () => {
  const mcpServerSource = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/mcp-server.ts'),
    'utf8',
  );

  it('imports and uses the tenant helper around the runWithCaller execution', () => {
    expect(mcpServerSource).toContain("from './middleware/mcp-tenant.js'");
    expect(mcpServerSource).toContain('resolveMcpTenant');
    expect(mcpServerSource).toContain('withMcpTenant');

    const validateAuthIdx = mcpServerSource.indexOf('await validateAuth(req, callerIdentity)');
    const resolveIdx = mcpServerSource.indexOf('await resolveMcpTenant(req)');
    const withIdx = mcpServerSource.indexOf('withMcpTenant(req, () => runWithCaller(');
    expect(validateAuthIdx).toBeGreaterThan(-1);
    expect(resolveIdx).toBeGreaterThan(validateAuthIdx);
    expect(withIdx).toBeGreaterThan(resolveIdx);

    // Both resolution failures write a 401 JSON response with the reason.
    expect(mcpServerSource).toContain('if (!tenantResolution.ok)');
    expect(mcpServerSource).toContain('if (!wrapped.ok)');
    expect(mcpServerSource).toContain('wrapped.reason');
  });

  it('keeps the /health branch before auth and tenant resolution', () => {
    const healthIdx = mcpServerSource.indexOf("if (req.url === '/health')");
    const resolveIdx = mcpServerSource.indexOf('await resolveMcpTenant(req)');
    expect(healthIdx).toBeGreaterThan(-1);
    expect(resolveIdx).toBeGreaterThan(healthIdx);
  });
});
