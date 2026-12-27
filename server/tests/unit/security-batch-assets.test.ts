/**
 * Security regression tests — assets batch:
 *  - createAssetUploadUrl binds owner to caller, allowlists content_type, bounds lifecycle_days
 *  - S3AssetService signed download URL enforces ownership; list_assets escapes regex
 *  - download-to-workspace rejects path traversal / absolute subdir / unsafe filename
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  uploadCalls: [] as Array<{ filename: string; contentType: string; options: any }>,
  assetDoc: null as any,
  listFilter: null as any,
}));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://signed.example/asset'),
}));

vi.mock('../../src/services/orchestration/asset-routes-service.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return actual;
});

import { Hono } from 'hono';
import { createAssetUploadUrl } from '../../src/services/orchestration/asset-routes-service.js';
import { create_assets_routes } from '../../src/routes/asset-routes.js';
import { S3AssetService, s3_asset_service } from '../../src/kernel/storage/s3-asset-service.js';
import { set_database_provider } from '../../src/kernel/auth/db-provider.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { ensureApiKeys } from '../../src/utils/api-key-manager.js';

const ADMIN_KEY = 'katra-admin-assets-security-test-key';
const envNames = ['KATRA_API_KEY', 'MCP_API_KEY', 'ADMIN_API_KEY'];

beforeEach(async () => {
  state.uploadCalls = [];
  state.assetDoc = null;
  state.listFilter = null;
  for (const name of envNames) delete process.env[name];
  process.env.KATRA_API_KEY = ADMIN_KEY;
  await ensureApiKeys().catch(() => {});
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of envNames) delete process.env[name];
});

describe('createAssetUploadUrl — owner binding, type allowlist, lifecycle bound', () => {
  it('binds owner to caller, rejects disallowed content types, bounds lifecycle', async () => {
    const uploadSpy = vi
      .spyOn(s3_asset_service, 'get_upload_url')
      .mockImplementation(async (filename, contentType, options) => {
        state.uploadCalls.push({ filename, contentType, options: options ?? {} });
        return { upload_url: 'https://upload', asset_id: 'a1', s3_key: 'k', fields: {} };
      });

    const badType = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      createAssetUploadUrl({ filename: 'x.html', content_type: 'text/html' }),
    );
    expect(badType.status).toBe(400);
    expect(uploadSpy).not.toHaveBeenCalled();

    const negative = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      createAssetUploadUrl({ filename: 'x.txt', content_type: 'text/plain', lifecycle_days: -5 }),
    );
    expect(negative.status).toBe(400);

    const ok = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      createAssetUploadUrl({
        filename: 'x.txt',
        content_type: 'TEXT/PLAIN',
        session_id: 's1',
        lifecycle_days: 99999,
      } as any),
    );
    expect(ok.status).toBe(200);
    expect(state.uploadCalls).toHaveLength(1);
    expect(state.uploadCalls[0].options.user_id).toBe('alice');
    expect(state.uploadCalls[0].contentType).toBe('text/plain');
    expect(state.uploadCalls[0].options.lifecycle_days).toBeLessThanOrEqual(365);
  });
});

describe('S3AssetService — download ownership and escaped listing regex', () => {
  it('denies signed download URLs for foreign assets and allows the owner', async () => {
    set_database_provider(() => ({
      collection: (name: string) => ({
        findOne: async () => (name === 'asset_metadata' ? state.assetDoc : null),
        updateOne: async () => ({ acknowledged: true }),
        countDocuments: async () => 0,
        find: (filter: any) => {
          state.listFilter = filter;
          const cursor: any = { sort: () => cursor, skip: () => cursor, limit: () => cursor, toArray: async () => [] };
          return cursor;
        },
      }),
    } as any));

    state.assetDoc = {
      asset_id: 'asset-1',
      user_id: 'alice',
      content_type: 'text/plain',
      file_size: 10,
      s3_key: 'k',
      s3_bucket: 'bucket',
      s3_url: 'https://s3/k',
      created_at: new Date(),
      access_count: 0,
    };
    const service = new S3AssetService();

    await expect(
      runWithCaller({ user_id: 'bob', trusted: false }, () =>
        service.get_download_url('asset-1', 60),
      ),
    ).rejects.toThrow(/not found/i);

    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_download_url('asset-1', 60),
    );
    expect(result.download_url).toBe('https://signed.example/asset');

    state.assetDoc.user_id = 'alice';
    state.listFilter = null;
    await service.list_assets({ content_type: 'image/(png)+' });
    expect(state.listFilter.content_type).toBeInstanceOf(RegExp);
    expect(state.listFilter.content_type.source).toBe('image\\/\\(png\\)\\+');
  });
});

describe('download-to-workspace — traversal and symlink containment', () => {
  let uploadRoot: string;

  beforeEach(() => {
    uploadRoot = mkdtempSync(join(tmpdir(), 'katra-uploads-'));
    process.env.KATRA_WORKSPACE_UPLOAD_DIR = uploadRoot;
  });

  afterEach(() => {
    delete process.env.KATRA_WORKSPACE_UPLOAD_DIR;
    if (uploadRoot) rmSync(uploadRoot, { recursive: true, force: true });
  });

  function makeApp() {
    const app = new Hono();
    app.route('/assets', create_assets_routes());
    return app;
  }

  it('rejects subdir traversal / absolute paths before fetching asset content', async () => {
    const getContentSpy = vi
      .spyOn(s3_asset_service, 'get_file_content')
      .mockResolvedValue({ buffer: Buffer.from('x'), content_type: 'text/plain', filename: 'x.txt' });
    const app = makeApp();

    for (const subdir of ['../../escape', '/tmp/escape', 'a/../../b']) {
      const res = await app.request(
        `http://localhost/assets/asset-1/download-to-workspace?subdir=${encodeURIComponent(subdir)}`,
        { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
      );
      expect(res.status).toBe(400);
    }
    expect(getContentSpy).not.toHaveBeenCalled();
    expect(existsSync(join(uploadRoot, '..', 'escape'))).toBe(false);
  });

  it('rejects malicious asset filenames from metadata', async () => {
    vi.spyOn(s3_asset_service, 'get_file_content').mockResolvedValue({
      buffer: Buffer.from('x'),
      content_type: 'text/plain',
      filename: '../evil.txt',
    });
    const app = makeApp();

    const res = await app.request(
      'http://localhost/assets/asset-1/download-to-workspace',
      { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
    );
    expect(res.status).toBe(400);
  });

  it('writes a safe asset inside the upload root', async () => {
    vi.spyOn(s3_asset_service, 'get_file_content').mockResolvedValue({
      buffer: Buffer.from('hello'),
      content_type: 'text/plain',
      filename: 'ok.txt',
    });
    vi.spyOn(s3_asset_service, 'get_asset_metadata').mockResolvedValue({
      content_type: 'text/plain',
    } as any);
    const app = makeApp();

    const res = await app.request(
      'http://localhost/assets/asset-1/download-to-workspace?subdir=sub',
      { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_KEY}` } },
    );
    expect(res.status).toBe(200);
    expect(existsSync(join(uploadRoot, 'sub', 'ok.txt'))).toBe(true);
  });
});
