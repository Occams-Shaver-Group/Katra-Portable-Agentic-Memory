/**
 * Security rescan regression tests: POST /assets/upload-direct enforces a
 * size limit, a content-type allowlist, and binds ownership to the caller.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  uploads: [] as Array<{ buffer: Buffer; filename: string; options: any }>,
  events: [] as any[],
}));

vi.mock('../../src/kernel/storage/s3-asset-service.js', () => ({
  s3_asset_service: {
    upload_asset: async (buffer: Buffer, filename: string, options: any) => {
      h.uploads.push({ buffer, filename, options });
      return { asset_id: 'asset-1', s3_key: '2026/12/27/asset-1.txt' };
    },
    get_upload_url: async () => ({ upload_url: 'https://upload', asset_id: 'a1', s3_key: 'k' }),
  },
}));

vi.mock('../../src/kernel/storage/asset-memory-service.js', () => ({
  insert_asset_upload_event: async (doc: any) => {
    h.events.push(doc);
  },
}));

vi.mock('../../src/kernel/auth/api-key-manager.js', () => ({
  validateKatraKey: (token: string) => token === 'katra-admin-upload-direct-test-key',
  resolveCallerIdentity: async () => ({ user_id: 'katra', trusted: true, resolved: true }),
  isKatraAuthConfigured: () => true,
  ensureApiKeys: async () => {},
}));

import { create_assets_routes } from '../../src/routes/asset-routes.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const ADMIN_KEY = 'katra-admin-upload-direct-test-key';
const MAX_B64 = Math.ceil((10 * 1024 * 1024 * 4) / 3) + 4;

const app = new Hono();
app.route('/assets', create_assets_routes());

function upload(body: unknown, caller: { user_id: string; trusted: boolean }) {
  return runWithCaller({ ...caller, resolved: true }, () =>
    app.request('http://localhost/assets/upload-direct', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ADMIN_KEY}`,
      },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  h.uploads = [];
  h.events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /assets/upload-direct — hardening', () => {
  it('pins ownership to the caller and ignores body.user_id', async () => {
    const res = await upload(
      {
        filename: 'note.txt',
        content_type: 'text/plain',
        data: Buffer.from('hello').toString('base64'),
        user_id: 'victim-user',
        session_id: 'sess-1',
      },
      { user_id: 'alice', trusted: false },
    );

    expect(res.status).toBe(200);
    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0].options.user_id).toBe('alice');
    expect(h.uploads[0].options.content_type).toBe('text/plain');
    expect(h.events).toHaveLength(1);
    expect(h.events[0].user_id).toBe('alice');
    expect(JSON.stringify(h.events)).not.toContain('victim-user');
  });

  it('rejects a disallowed or missing content type', async () => {
    for (const content_type of ['text/html', 'application/x-php', undefined]) {
      const res = await upload(
        {
          filename: 'evil.html',
          content_type,
          data: Buffer.from('<html>').toString('base64'),
        },
        { user_id: 'alice', trusted: false },
      );
      expect(res.status, String(content_type)).toBe(400);
    }
    expect(h.uploads).toHaveLength(0);
  });

  it('rejects a body whose base64 payload exceeds the 10MB decoded limit', async () => {
    const res = await upload(
      {
        filename: 'big.txt',
        content_type: 'text/plain',
        data: 'A'.repeat(MAX_B64 + 1),
      },
      { user_id: 'alice', trusted: false },
    );
    expect(res.status).toBe(413);
    expect(h.uploads).toHaveLength(0);
  });

  it('rejects invalid data types and malformed bodies', async () => {
    for (const data of [{ $ne: null }, 123, '']) {
      const res = await upload(
        { filename: 'x.txt', content_type: 'text/plain', data },
        { user_id: 'alice', trusted: false },
      );
      expect(res.status).toBe(400);
    }
    expect(h.uploads).toHaveLength(0);
  });
});
