/**
 * Security rescan regression test: resolveSharedId ignores a caller-supplied
 * shared_id in shared mode (configured communal scope is authoritative).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({ settingsDoc: null as any }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) =>
      name === 'system_settings'
        ? { findOne: async () => h.settingsDoc }
        : { findOne: async () => null },
  }),
  is_database_connected: () => true,
}));

import {
  resolveSharedId,
  invalidateScopeCache,
} from '../../src/services/memory/memory-scope-service.js';

beforeEach(() => {
  h.settingsDoc = null;
  invalidateScopeCache();
});

afterEach(() => {
  invalidateScopeCache();
});

describe('resolveSharedId — shared mode ignores caller input', () => {
  it('returns the configured shared_id even when the caller supplies another one', async () => {
    h.settingsDoc = {
      key: 'memory_scope',
      mode: 'shared',
      shared_id: 'communal-team',
      hybrid_visible_user_ids: [],
    };
    invalidateScopeCache();

    await expect(resolveSharedId('attacker-team')).resolves.toBe('communal-team');
    await expect(resolveSharedId(undefined)).resolves.toBe('communal-team');
  });

  it('keeps hybrid-mode behavior and returns null in personal mode', async () => {
    h.settingsDoc = {
      key: 'memory_scope',
      mode: 'hybrid',
      shared_id: 'communal-team',
      hybrid_visible_user_ids: [],
    };
    invalidateScopeCache();
    await expect(resolveSharedId('team-y')).resolves.toBe('team-y');

    h.settingsDoc = {
      key: 'memory_scope',
      mode: 'personal',
      shared_id: null,
      hybrid_visible_user_ids: [],
    };
    invalidateScopeCache();
    await expect(resolveSharedId('team-y')).resolves.toBeNull();
  });
});
