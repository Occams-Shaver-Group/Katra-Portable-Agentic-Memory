/**
 * Security rescan 3 regression tests.
 *
 * - getMemoryDiagnostics fails closed when the resolved caller user id is
 *   empty/whitespace, and every count (base collections, embeddings,
 *   unprocessed events) is scoped through buildScopeFilter(userId) — never
 *   estimatedDocumentCount() or an unscoped countDocuments().
 * - registerClientKeyIdentity / ensureClientKeys reject empty user_ids and
 *   key hashes.
 * - ensureClientKeys never maps the retired shared MCP/ADMIN key to the local
 *   identity, drops any already-stored legacy mapping (matching env keys,
 *   validators, or the persisted generated_api_keys hash), and persists the
 *   cleaned list while validateMcpKey() still accepts the MCP key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => {
  const state: any = {
    docs: new Map<string, any>(),
    countCalls: [] as Array<{ collection: string; filter: Record<string, unknown> }>,
    updateCalls: [] as Array<{ collection: string; key: string }>,
    estimatedCalls: 0,
    connected: true,
    db: null as any,
  };

  const db = {
    collection: (name: string) => ({
      findOne: async (query: { key?: string }) => {
        if (!query || typeof query.key !== 'string') return null;
        return state.docs.get(`${name}:${query.key}`) ?? null;
      },
      updateOne: async (query: { key: string }, update: any) => {
        const mapKey = `${name}:${query.key}`;
        const next = { ...(state.docs.get(mapKey) ?? {}) };
        for (const [k, v] of Object.entries(update?.$set ?? {})) {
          if (k.startsWith('value.')) {
            const current =
              next.value && typeof next.value === 'object' ? { ...next.value } : {};
            (current as Record<string, unknown>)[k.slice(6)] = v;
            next.value = current;
          } else {
            next[k] = v;
          }
        }
        for (const k of Object.keys(update?.$unset ?? {})) {
          if (k.startsWith('value.') && next.value && typeof next.value === 'object') {
            delete next.value[k.slice(6)];
          }
        }
        state.docs.set(mapKey, next);
        state.updateCalls.push({ collection: name, key: query.key });
        return { modifiedCount: 1, upsertedCount: 1 };
      },
      countDocuments: async (filter: Record<string, unknown>) => {
        state.countCalls.push({ collection: name, filter });
        return 7;
      },
      estimatedDocumentCount: async () => {
        state.estimatedCalls += 1;
        return 999;
      },
    }),
  };
  state.db = db;
  state.reset = () => {
    state.docs.clear();
    state.countCalls.length = 0;
    state.updateCalls.length = 0;
    state.estimatedCalls = 0;
    state.connected = true;
  };
  return state;
});

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.connected,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: h.connected }),
  get_client: () => null,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.connected,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

import { getMemoryDiagnostics } from '../../src/services/orchestration/read-tools-service.js';
import { invalidateScopeCache } from '../../src/services/memory/memory-scope-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import {
  clearClientKeyIdentities,
  ensureApiKeys,
  ensureClientKeys,
  getClientKeyIdentityCount,
  hashApiKey,
  LOCAL_IDENTITY_ID,
  registerClientKeyIdentity,
  resolveCallerIdentity,
  validateMcpKey,
} from '../../src/utils/api-key-manager.js';

const ENV_NAMES = [
  'MCP_API_KEY',
  'ADMIN_API_KEY',
  'KATRA_API_KEY',
  'BACKUP_MCP_KEYS',
  'BACKUP_KATRA_KEYS',
  'KATRA_EXTRA_IDENTITIES',
];

const LEGACY_MCP_KEY = 'katra-mcp-rescan3-legacy-key';
const STORED_LEGACY_KEY = 'katra-mcp-rescan3-stored-key';
const ADMIN_KEY = 'katra-admin-rescan3-key';

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of ENV_NAMES) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
  h.reset();
  clearClientKeyIdentities();
  invalidateScopeCache();
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    const value = savedEnv.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  clearClientKeyIdentities();
  invalidateScopeCache();
});

describe('getMemoryDiagnostics — fail-closed scoped counts', () => {
  it('refuses an empty or whitespace resolved identity without querying any count', async () => {
    for (const emptyId of ['', '   ']) {
      h.reset();
      const out = await runWithCaller(
        { user_id: emptyId, trusted: false, resolved: true },
        () => getMemoryDiagnostics({}),
      );
      expect(out).toHaveLength(1);
      expect(out[0].text).toContain('No caller identity scope');
      expect(h.countCalls).toHaveLength(0);
      expect(h.estimatedCalls).toBe(0);
    }
  });

  it('scopes every collection, embedding and unprocessed count to an untrusted caller', async () => {
    const out = await runWithCaller(
      { user_id: 'agent-a', trusted: false, resolved: true },
      () => getMemoryDiagnostics({ user_id: 'katra' }),
    );

    expect(h.estimatedCalls).toBe(0);
    expect(h.countCalls).toHaveLength(8);
    for (const call of h.countCalls) {
      expect(call.filter, call.collection).toMatchObject({ user_id: 'agent-a' });
    }
    expect(h.countCalls.some(call =>
      call.collection === 'semantic_facts' && call.filter.embedding !== undefined,
    )).toBe(true);
    expect(h.countCalls.some(call =>
      call.collection === 'episodic_events' && call.filter['metadata.processed'] !== undefined,
    )).toBe(true);

    expect(out[0].text).toContain('### Documents (user: agent-a)');
    expect(out[0].text).not.toContain('estimated');
  });

  it('uses the explicitly supplied user_id only for a trusted caller, still scoped', async () => {
    await runWithCaller(
      { user_id: 'katra', trusted: true, resolved: true },
      () => getMemoryDiagnostics({ user_id: 'agent-b' }),
    );

    expect(h.estimatedCalls).toBe(0);
    expect(h.countCalls).toHaveLength(8);
    for (const call of h.countCalls) {
      expect(call.filter).toMatchObject({ user_id: 'agent-b' });
    }
  });
});

describe('client-key identity registration hardening', () => {
  it('ignores empty or whitespace user_ids and empty hashes', async () => {
    const key = 'katra-agent-empty-user-key';
    registerClientKeyIdentity(hashApiKey(key), '');
    registerClientKeyIdentity(hashApiKey(key), '   ');
    registerClientKeyIdentity('', 'agent-z');
    registerClientKeyIdentity('   ', 'agent-z');

    expect(getClientKeyIdentityCount()).toBe(0);
    expect(await resolveCallerIdentity({
      remoteAddress: '192.0.2.10',
      headers: { 'x-mcp-auth': key },
      url: '/mcp',
    })).toBeNull();
  });

  it('registers a valid mapping with a trimmed user_id', async () => {
    const key = 'katra-agent-valid-trimmed-key';
    registerClientKeyIdentity(hashApiKey(key), ' agent-a ');
    expect(await resolveCallerIdentity({
      remoteAddress: '192.0.2.10',
      headers: { 'x-mcp-auth': key },
      url: '/mcp',
    })).toEqual({ user_id: 'agent-a', trusted: false, resolved: true });
  });

  it('ensureClientKeys drops stored records with empty user_ids or key hashes', async () => {
    const validHash = hashApiKey('katra-agent-valid-key');
    h.docs.set('test_settings:client_keys', {
      key: 'client_keys',
      value: [
        { key_hash: validHash, user_id: 'agent-a', display_name: 'Agent-A', created_at: '2026-12-27T00:00:00.000Z' },
        { key_hash: hashApiKey('katra-blank-user-key'), user_id: '   ', display_name: 'Blank', created_at: '2026-12-27T00:00:00.000Z' },
        { key_hash: '   ', user_id: 'agent-b', display_name: 'Agent-B', created_at: '2026-12-27T00:00:00.000Z' },
      ],
    });

    await ensureClientKeys({ collection: 'test_settings', settingsKey: 'client_keys' });

    const stored = h.docs.get('test_settings:client_keys').value;
    expect(stored).toHaveLength(1);
    expect(stored[0].user_id).toBe('agent-a');
    expect(stored[0].key_hash).toBe(validHash);
    expect(getClientKeyIdentityCount()).toBe(1);
  });
});

describe('ensureClientKeys — legacy MCP key mappings are revoked', () => {
  it('never maps MCP_API_KEY to the local identity; validateMcpKey still works and non-loopback rejects', async () => {
    process.env.MCP_API_KEY = LEGACY_MCP_KEY;
    process.env.KATRA_API_KEY = ADMIN_KEY;
    h.docs.set('system_settings:client_keys', {
      key: 'client_keys',
      value: [
        {
          key_hash: hashApiKey(LEGACY_MCP_KEY),
          user_id: LOCAL_IDENTITY_ID,
          display_name: 'Katra',
          created_at: '2026-12-27T00:00:00.000Z',
        },
        {
          key_hash: hashApiKey('katra-agent-keep-key'),
          user_id: 'agent-keep',
          display_name: 'Agent-Keep',
          created_at: '2026-12-27T00:00:00.000Z',
        },
      ],
    });

    await ensureApiKeys();
    await ensureClientKeys();

    // The retired MCP key still validates as an MCP credential ...
    expect(validateMcpKey(LEGACY_MCP_KEY)).toBe(true);

    // ... but its stored local-identity mapping was dropped and persisted.
    const stored = h.docs.get('system_settings:client_keys').value;
    expect(stored.map((r: any) => r.user_id)).toEqual(['agent-keep']);
    expect(stored.some((r: any) => r.key_hash === hashApiKey(LEGACY_MCP_KEY))).toBe(false);
    expect(h.updateCalls.some(call => call.collection === 'system_settings' && call.key === 'client_keys')).toBe(true);

    expect(await resolveCallerIdentity({
      remoteAddress: '192.0.2.99',
      headers: { authorization: `Bearer ${LEGACY_MCP_KEY}` },
      url: '/mcp',
    })).toBeNull();
    expect(await resolveCallerIdentity({
      remoteAddress: '192.0.2.99',
      headers: { authorization: 'Bearer katra-agent-keep-key' },
      url: '/mcp',
    })).toEqual({ user_id: 'agent-keep', trusted: false, resolved: true });
  });

  it('drops stored records matching the persisted generated_api_keys MCP hash', async () => {
    const storedLegacyHash = hashApiKey(STORED_LEGACY_KEY);
    h.docs.set('system_settings:generated_api_keys', {
      key: 'generated_api_keys',
      value: { mcp_api_key_hash: storedLegacyHash },
    });
    h.docs.set('system_settings:client_keys', {
      key: 'client_keys',
      value: [
        {
          key_hash: storedLegacyHash,
          user_id: LOCAL_IDENTITY_ID,
          display_name: 'Katra',
          created_at: '2026-12-27T00:00:00.000Z',
        },
        {
          key_hash: hashApiKey('katra-agent-keep-key-2'),
          user_id: 'agent-keep',
          display_name: 'Agent-Keep',
          created_at: '2026-12-27T00:00:00.000Z',
        },
      ],
    });

    await ensureClientKeys();

    const stored = h.docs.get('system_settings:client_keys').value;
    expect(stored.map((r: any) => r.user_id)).toEqual(['agent-keep']);
    expect(stored.some((r: any) => r.key_hash === storedLegacyHash)).toBe(false);
    expect(await resolveCallerIdentity({
      remoteAddress: '192.0.2.99',
      headers: { 'x-mcp-auth': STORED_LEGACY_KEY },
      url: '/mcp',
    })).toBeNull();
  });
});
