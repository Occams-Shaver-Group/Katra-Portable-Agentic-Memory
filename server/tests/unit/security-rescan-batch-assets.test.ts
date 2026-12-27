/**
 * Security rescan regression tests — assets:
 *  - list_assets pins untrusted callers to their own identity
 *  - list_assets rejects NoSQL operator values and arbitrary sort fields
 *  - get_asset_metadata enforces ownership
 *  - get_upload_url enforces content-type allowlist, filename validation and
 *    signs ContentLength when the exact size is supplied
 *  - verify_uploaded_asset verifies size/content-type via HeadObject and
 *    removes invalid uploads
 *  - createAssetUploadUrl rejects path-like filenames
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDb } from '../helpers/fake-mongo.js';
import { set_database_provider } from '../../src/kernel/auth/db-provider.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const signed = vi.hoisted(() => ({ commands: [] as any[] }));

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async (_client: unknown, command: any) => {
    signed.commands.push(command);
    return 'https://signed.example/upload';
  }),
}));

import {
  S3AssetService,
  ALLOWED_ASSET_CONTENT_TYPES,
} from '../../src/kernel/storage/s3-asset-service.js';
import { createAssetUploadUrl } from '../../src/services/orchestration/asset-routes-service.js';

let fake: FakeDb;
let service: S3AssetService;

function seedAsset(overrides: Record<string, any> = {}) {
  const doc = {
    asset_id: overrides.asset_id ?? 'asset-1',
    user_id: overrides.user_id ?? 'alice',
    session_id: 'sess-1',
    original_filename: 'report.txt',
    content_type: 'text/plain',
    file_size: 10,
    s3_key: '2026/12/27/asset-1.txt',
    s3_bucket: 'cognitive-memory-assets',
    s3_url: 'https://s3/asset-1',
    created_at: new Date('2026-12-27T00:00:00Z'),
    access_count: 0,
    ...overrides,
  };
  fake.collection('asset_metadata').docs.push(doc);
  return doc;
}

beforeEach(() => {
  fake = new FakeDb();
  set_database_provider(() => fake.asDb());
  signed.commands = [];
  service = new S3AssetService();
  vi.restoreAllMocks();
});

describe('S3 list_assets — caller ownership and runtime option validation', () => {
  it('pins an untrusted caller to its own identity even if user_id is supplied', async () => {
    seedAsset({ asset_id: 'alice-asset', user_id: 'alice' });
    seedAsset({ asset_id: 'bob-asset', user_id: 'bob' });

    const result = await runWithCaller({ user_id: 'bob', trusted: false }, () =>
      service.list_assets({ user_id: 'alice' }),
    );

    expect(result.assets.map((a) => a.asset_id)).toEqual(['bob-asset']);
    expect(result.assets[0].user_id).toBe('bob');
  });

  it('allows a trusted operator to scope by user_id, and pins no-id untrusted listings to caller', async () => {
    seedAsset({ asset_id: 'alice-asset', user_id: 'alice' });
    seedAsset({ asset_id: 'bob-asset', user_id: 'bob' });

    const trusted = await runWithCaller({ user_id: 'operator', trusted: true }, () =>
      service.list_assets({ user_id: 'alice' }),
    );
    expect(trusted.assets.map((a) => a.asset_id)).toEqual(['alice-asset']);

    const pinned = await runWithCaller({ user_id: 'bob', trusted: false }, () =>
      service.list_assets({}),
    );
    expect(pinned.assets.map((a) => a.asset_id)).toEqual(['bob-asset']);
  });

  it('rejects operator injection values in filter fields', async () => {
    await expect(
      service.list_assets({ user_id: { $ne: null } } as any),
    ).rejects.toThrow(/Invalid user_id/);
    await expect(
      service.list_assets({ session_id: { $ne: null } } as any),
    ).rejects.toThrow(/Invalid session_id/);
    await expect(
      service.list_assets({ content_type: { $regex: '.*' } } as any),
    ).rejects.toThrow(/Invalid content_type/);
    await expect(
      service.list_assets({ tags: { $ne: null } } as any),
    ).rejects.toThrow(/Invalid tags/);
    await expect(
      service.list_assets({ tags: [{ $gt: '' }] } as any),
    ).rejects.toThrow(/Invalid tags/);
    await expect(
      service.list_assets({ limit: { $gt: 0 } } as any),
    ).rejects.toThrow(/Invalid limit/);
  });

  it('rejects arbitrary sort fields and sort directions', async () => {
    await expect(
      service.list_assets({ sort_by: '$where' as any }),
    ).rejects.toThrow(/Invalid sort_by/);
    await expect(
      service.list_assets({ sort_by: 'content' as any }),
    ).rejects.toThrow(/Invalid sort_by/);
    await expect(
      service.list_assets({ sort_order: 'sideways' as any }),
    ).rejects.toThrow(/Invalid sort_order/);
  });
});

describe('S3 get_asset_metadata — ownership enforcement', () => {
  it('hides a foreign asset and returns the owner asset', async () => {
    seedAsset({ asset_id: 'alice-asset', user_id: 'alice' });

    await expect(
      runWithCaller({ user_id: 'bob', trusted: false }, () =>
        service.get_asset_metadata('alice-asset'),
      ),
    ).rejects.toThrow(/Asset not found/);

    const own = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_asset_metadata('alice-asset'),
    );
    expect(own?.asset_id).toBe('alice-asset');
  });
});

describe('S3 get_upload_url — content-type, filename and size restrictions', () => {
  it('rejects disallowed content types including active HTML/SVG', async () => {
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        service.get_upload_url('x.html', 'text/html'),
      ),
    ).rejects.toThrow(/Unsupported content_type/);
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        service.get_upload_url('x.svg', 'image/svg+xml'),
      ),
    ).rejects.toThrow(/Unsupported content_type/);
    for (const type of ALLOWED_ASSET_CONTENT_TYPES) {
      await expect(
        runWithCaller({ user_id: 'alice', trusted: false }, () =>
          service.get_upload_url('ok.txt', type),
        ),
      ).resolves.toMatchObject({ max_size_bytes: expect.any(Number) });
    }
  });

  it('rejects path-like/control/short-dot filenames and binds owner to caller', async () => {
    for (const bad of ['../evil.txt', 'dir/file.txt', 'dir\\file.txt', '..', '.', 'a\u0000b.txt', 'a'.repeat(300)]) {
      await expect(
        runWithCaller({ user_id: 'alice', trusted: false }, () =>
          service.get_upload_url(bad, 'text/plain'),
        ),
      ).rejects.toThrow(/Invalid filename/);
    }

    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_upload_url('report.txt', 'TEXT/PLAIN', { user_id: 'victim' }),
    );
    expect(result.fields['x-amz-meta-user-id']).toBe('alice');
    const stored = fake.collection('asset_metadata').docs.find((d) => d.asset_id === result.asset_id);
    expect(stored?.user_id).toBe('alice');
    expect(stored?.original_filename).toBe('report.txt');
    expect(stored?.content_type).toBe('text/plain');
    expect(stored?.s3_key).toMatch(/\.txt$/);
  });

  it('signs Content-Length for an exact declared file_size and rejects invalid sizes', async () => {
    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_upload_url('report.txt', 'text/plain', { file_size: 123 }),
    );
    const command = signed.commands.at(-1);
    expect(command.input.ContentLength).toBe(123);
    expect(result.fields['Content-Length']).toBe('123');

    for (const bad of [0, -1, 1.5, NaN, '12']) {
      await expect(
        runWithCaller({ user_id: 'alice', trusted: false }, () =>
          service.get_upload_url('report.txt', 'text/plain', { file_size: bad as any }),
        ),
      ).rejects.toThrow(/Invalid file_size/);
    }
  });
});

describe('S3 verify_uploaded_asset — post-upload HeadObject verification', () => {
  it('persists the verified byte size and rejects mismatched content type or oversize objects', async () => {
    const created = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_upload_url('report.txt', 'text/plain'),
    );
    expect(
      fake.collection('asset_metadata').docs.find((d) => d.asset_id === created.asset_id)?.file_size,
    ).toBe(0);

    const send = vi.fn(async (command: any) => {
      if (command.constructor?.name === 'HeadObjectCommand') {
        return { ContentLength: 42, ContentType: 'text/plain; charset=utf-8' };
      }
      return {};
    });
    (service as any).s3_client.send = send;

    const verified = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.verify_uploaded_asset(created.asset_id),
    );
    expect(verified.file_size).toBe(42);
    expect(
      fake.collection('asset_metadata').docs.find((d) => d.asset_id === created.asset_id)?.file_size,
    ).toBe(42);

    // Type mismatch is rejected, deleted in S3 and removed from metadata.
    const bad = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_upload_url('report.txt', 'text/plain'),
    );
    (service as any).s3_client.send = vi.fn(async (command: any) => {
      if (command.constructor?.name === 'HeadObjectCommand') {
        return { ContentLength: 42, ContentType: 'text/html' };
      }
      return {};
    });
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        service.verify_uploaded_asset(bad.asset_id),
      ),
    ).rejects.toThrow(/verification failed/);
    expect(
      fake.collection('asset_metadata').docs.find((d) => d.asset_id === bad.asset_id),
    ).toBeUndefined();

    // Oversize is rejected too.
    const huge = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      service.get_upload_url('report.txt', 'text/plain'),
    );
    (service as any).s3_client.send = vi.fn(async (command: any) => {
      if (command.constructor?.name === 'HeadObjectCommand') {
        return { ContentLength: 6 * 1024 * 1024 * 1024, ContentType: 'text/plain' };
      }
      return {};
    });
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        service.verify_uploaded_asset(huge.asset_id),
      ),
    ).rejects.toThrow(/verification failed/);
  });
});

describe('asset-routes-service — filename validation', () => {
  it('rejects path traversal and control characters before calling the S3 service', async () => {
    for (const bad of ['../evil.txt', 'a/b.txt', 'a\\b.txt', '.', '..', 'a\u0007b.txt', 'x'.repeat(300)]) {
      const result = await createAssetUploadUrl({ filename: bad, content_type: 'text/plain' });
      expect(result.status).toBe(400);
      expect(result.body.error).toBe('Invalid filename');
    }
  });
});
