/**
 * Unit tests: F7.1 strict scope cutover
 *
 * With KATRA_STRICT_SCOPE enabled (the default) buildScopeFilter must fail
 * closed with ScopeViolationError when an identity is missing instead of
 * silently falling back to DEFAULT_USER_ID. Deployments can opt out with
 * KATRA_STRICT_SCOPE='0' | 'false' | 'off' | 'no' and keep the legacy fallback.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const dbState = vi.hoisted(() => ({ fake: null as any }));

vi.mock('../../src/database/connection.js', async () => {
  const { FakeDb } = await import('../helpers/fake-mongo.js');
  if (!dbState.fake) dbState.fake = new FakeDb();
  return {
    get_database: () => dbState.fake.asDb(),
    is_database_connected: () => true,
    connect_to_mongodb: async () => null,
    close_connection: async () => {},
  };
});

import { FakeDb } from '../helpers/fake-mongo.js';
import {
  buildScopeFilter,
  strictScopeEnabled,
  ScopeViolationError,
  DEFAULT_USER_ID,
  invalidateScopeCache,
} from '../../src/services/memory/memory-scope-service.js';
import { runWithCaller, resolveUserId } from '../../src/kernel/auth/caller-identity.js';

function setScope(doc: Record<string, unknown> | null): void {
  const db: FakeDb = dbState.fake;
  db.collection('system_settings').docs = doc
    ? [{ _id: 'scope-1', key: 'memory_scope', ...doc }]
    : [];
  invalidateScopeCache();
}

describe('strict scope gate — F7.1', () => {
  let previousStrict: string | undefined;

  beforeEach(() => {
    previousStrict = process.env.KATRA_STRICT_SCOPE;
    delete process.env.KATRA_STRICT_SCOPE;
    dbState.fake ??= new FakeDb();
    dbState.fake.reset();
    invalidateScopeCache();
  });

  afterEach(() => {
    if (previousStrict === undefined) delete process.env.KATRA_STRICT_SCOPE;
    else process.env.KATRA_STRICT_SCOPE = previousStrict;
    dbState.fake?.reset();
    invalidateScopeCache();
  });

  describe('strictScopeEnabled()', () => {
    it('defaults to true when KATRA_STRICT_SCOPE is unset', () => {
      expect(process.env.KATRA_STRICT_SCOPE).toBeUndefined();
      expect(strictScopeEnabled()).toBe(true);
    });

    it.each(['0', 'false', 'OFF', ' no ', 'False', 'Off', 'NO'])(
      'disables strict scope for %j',
      (token) => {
        process.env.KATRA_STRICT_SCOPE = token;
        expect(strictScopeEnabled()).toBe(false);
      },
    );

    it.each(['1', 'true', 'yes', 'bogus', '', '  ', 'enabled'])(
      'fails closed (true) for %j',
      (token) => {
        process.env.KATRA_STRICT_SCOPE = token;
        expect(strictScopeEnabled()).toBe(true);
      },
    );
  });

  describe('strict mode — personal (and no settings doc)', () => {
    it('throws ScopeViolationError when no user_id is supplied', async () => {
      await expect(buildScopeFilter()).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter()).rejects.toMatchObject({
        name: 'ScopeViolationError',
        message: expect.stringMatching(/^strict scope:/),
      });
    });

    it('throws on empty and whitespace-only user_id', async () => {
      await expect(buildScopeFilter('')).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter('   ')).rejects.toThrow(ScopeViolationError);
    });

    it('scopes to a supplied user_id and trims it', async () => {
      await expect(buildScopeFilter('alice')).resolves.toEqual({ user_id: 'alice' });
      await expect(buildScopeFilter(' alice ')).resolves.toEqual({ user_id: 'alice' });
    });

    it('applies the same strict rule to the default/unknown scope mode', async () => {
      setScope({ mode: 'legacy-unknown' });
      await expect(buildScopeFilter()).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter('alice')).resolves.toEqual({ user_id: 'alice' });
    });
  });

  describe('strict mode — hybrid', () => {
    beforeEach(() => {
      setScope({ mode: 'hybrid', shared_id: null, hybrid_visible_user_ids: [] });
    });

    it('throws when no user_id and no shared_id/visible users exist', async () => {
      await expect(buildScopeFilter()).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter('')).rejects.toThrow(/strict scope:/);
    });

    it('builds $or from a supplied user_id', async () => {
      await expect(buildScopeFilter('alice')).resolves.toEqual({ $or: [{ user_id: 'alice' }] });
    });

    it('returns the shared condition without a user_id when shared_id is configured', async () => {
      setScope({ mode: 'hybrid', shared_id: 'team', hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter()).resolves.toEqual({ $or: [{ shared_id: 'team' }] });
      await expect(buildScopeFilter('alice')).resolves.toEqual({
        $or: [{ user_id: 'alice' }, { shared_id: 'team' }],
      });
    });
  });

  describe('strict mode — shared', () => {
    it('returns the shared filter without a user_id when shared_id is configured', async () => {
      setScope({ mode: 'shared', shared_id: 'team-123', hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter()).resolves.toEqual({ shared_id: 'team-123' });
      await expect(buildScopeFilter('alice')).resolves.toEqual({ shared_id: 'team-123' });
    });

    it('throws when shared_id is missing, even when a user_id is supplied', async () => {
      setScope({ mode: 'shared', shared_id: null, hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter()).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter('alice')).rejects.toThrow(ScopeViolationError);
      await expect(buildScopeFilter('alice')).rejects.toMatchObject({
        message: expect.stringMatching(/^strict scope:/),
      });
    });
  });

  describe('strict scope disabled — legacy fallback behaviour', () => {
    beforeEach(() => {
      process.env.KATRA_STRICT_SCOPE = '0';
    });

    it('personal with no settings doc falls back to DEFAULT_USER_ID', async () => {
      await expect(buildScopeFilter()).resolves.toEqual({ user_id: DEFAULT_USER_ID });
    });

    it('personal still uses a supplied user_id', async () => {
      setScope({ mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter('alice')).resolves.toEqual({ user_id: 'alice' });
    });

    it('hybrid with no conditions falls back to DEFAULT_USER_ID', async () => {
      setScope({ mode: 'hybrid', shared_id: null, hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter()).resolves.toEqual({ user_id: DEFAULT_USER_ID });
    });

    it('shared without a shared_id falls back to DEFAULT_USER_ID', async () => {
      setScope({ mode: 'shared', shared_id: null, hybrid_visible_user_ids: [] });
      await expect(buildScopeFilter()).resolves.toEqual({ user_id: DEFAULT_USER_ID });
    });
  });

  describe('ScopeViolationError', () => {
    it('is an Error named ScopeViolationError', () => {
      const err = new ScopeViolationError('strict scope: test');
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('ScopeViolationError');
      expect(err.message).toBe('strict scope: test');
    });
  });

  describe('caller-resolved identity still works under strict mode', () => {
    it('trusted/untrusted resolution through resolveUserId passes a non-empty id', async () => {
      setScope({ mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] });

      const filter = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
        buildScopeFilter(resolveUserId('bob')),
      );
      expect(filter).toEqual({ user_id: 'alice' });

      const trustedFilter = await runWithCaller({ user_id: 'alice', trusted: true }, () =>
        buildScopeFilter(resolveUserId('bob')),
      );
      expect(trustedFilter).toEqual({ user_id: 'bob' });
    });
  });
});
