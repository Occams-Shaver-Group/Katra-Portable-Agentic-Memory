/**
 * Security regression tests: vault capability SSRF address parsing and
 * secret-injection destination allowlisting.
 *
 * DB-free: uses an in-memory VaultStore stub; audit writes are swallowed by
 * the capability layer when no database is connected.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCapability } from '../../src/services/integration/vault/capability.js';
import type { CapabilityInput, CapabilityOptions } from '../../src/services/integration/vault/capability.js';
import type { CallerIdentity } from '../../src/kernel/auth/caller-identity.js';
import type { SecretMeta, VaultStore } from '../../src/kernel/vault/store.js';

const AGENT_C: CallerIdentity = { user_id: 'agent-c', trusted: false };
const SECRET_ID = 'agent-c/agentmail-api-key';
const SECRET_VALUE = 'sk-security-test-secret-value-9f3c2d1e';
const PUBLIC_IP = '93.184.216.34';

function metaFor(
  service: string | null,
  opts: { approvalRequired?: boolean } = {},
): SecretMeta {
  return {
    secret_id: SECRET_ID,
    name: 'agentmail-api-key',
    owner: { user_id: 'agent-c' },
    acl: { readers: [] },
    service,
    kind: 'api_key',
    meta: {
      created_by: 'agent-c',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
      rotation_due_at: null,
    },
    flags: {
      rotatable: true,
      approval_required: opts.approvalRequired ?? true,
    },
  };
}

function makeStore(
  meta: SecretMeta,
  opts: { approved?: boolean } = {},
): VaultStore {
  const approved = opts.approved ?? true;
  return {
    getSecretMeta: async (_caller: CallerIdentity, secretId: string) =>
      secretId === meta.secret_id ? meta : null,
    hasActiveApproval: async () => approved,
    openSecretValue: async () => SECRET_VALUE,
  } as unknown as VaultStore;
}

function makeCapability(
  opts: {
    service?: string | null;
    approvalRequired?: boolean;
    approved?: boolean;
    fetchImpl?: typeof fetch;
    resolveHost?: (host: string) => Promise<string[]>;
  } = {},
) {
  const meta = metaFor(
    opts.service === undefined ? 'agentmail' : opts.service,
    { approvalRequired: opts.approvalRequired },
  );
  const store = makeStore(meta, { approved: opts.approved });
  const fetchSpy = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
  const resolveHost = vi.fn(
    opts.resolveHost ?? (async () => [PUBLIC_IP]),
  );
  const cap = createCapability({
    store,
    fetchImpl: (opts.fetchImpl ?? fetchSpy) as unknown as typeof fetch,
    resolveHost,
  });
  return { cap, fetchSpy, resolveHost };
}

function input(over: Partial<CapabilityInput> = {}): CapabilityInput {
  return {
    caller: AGENT_C,
    secretId: SECRET_ID,
    service: 'agentmail',
    method: 'POST',
    url: 'https://api.agentmail.to/v0/inboxes',
    injectHeader: 'X-Api-Key',
    body: '{"name":"acme"}',
    ...over,
  };
}

afterEach(() => {
  delete process.env.KATRA_VAULT_ALLOWED_HOSTS;
  delete process.env.KATRA_VAULT_ALLOWED_HOSTS_CUSTOM_SERVICE;
  delete process.env.KATRA_VAULT_ALLOWED_HOSTS_OTHER;
});

describe('vaultHttp destination allowlist (secret exfiltration guard)', () => {
  it('allows the built-in AgentMail API destination', async () => {
    const { cap, fetchSpy } = makeCapability();
    const result = await cap.vaultHttp(input());
    expect(result).toEqual({ status: 200, body: '{"ok":true}' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('normalizes hostname case and a trailing DNS dot', async () => {
    const { cap, fetchSpy } = makeCapability();
    const result = await cap.vaultHttp(
      input({ url: 'https://API.AGENTMAIL.TO./v0/inboxes' }),
    );
    expect(result.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks a caller-controlled public host before opening or sending the secret', async () => {
    const { cap, fetchSpy } = makeCapability();
    const result = await cap.vaultHttp(
      input({ url: 'https://evil.example.com/collect' }),
    );
    expect(result).toEqual({
      status: 0,
      body: '',
      blocked: { reason: 'destination not allowed' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
  });

  it('blocks suffix/lookalike hosts that merely start with an allowed host', async () => {
    const { cap, fetchSpy } = makeCapability();
    for (const url of [
      'https://api.agentmail.to.evil.example/collect',
      'https://evilapi.agentmail.to/collect',
      'https://agentmail.to.evil.example/collect',
    ]) {
      const result = await cap.vaultHttp(input({ url }));
      expect(result.blocked).toEqual({ reason: 'destination not allowed' });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks an arbitrary public host for an unknown/unconfigured service', async () => {
    const { cap, fetchSpy } = makeCapability({ service: 'custom-service' });
    const result = await cap.vaultHttp(
      input({
        service: 'custom-service',
        url: 'https://api.attacker.example/collect',
      }),
    );
    expect(result.blocked).toEqual({ reason: 'destination not allowed' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows an operator-configured per-service destination host', async () => {
    process.env.KATRA_VAULT_ALLOWED_HOSTS_CUSTOM_SERVICE =
      'api.custom.example,.partner.custom.example';
    const { cap, fetchSpy } = makeCapability({ service: 'custom-service' });

    const ok = await cap.vaultHttp(
      input({
        service: 'custom-service',
        url: 'https://api.custom.example/v1/use',
      }),
    );
    expect(ok.status).toBe(200);
    const sub = await cap.vaultHttp(
      input({
        service: 'custom-service',
        url: 'https://sub.partner.custom.example/v1/use',
      }),
    );
    expect(sub.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const blocked = await cap.vaultHttp(
      input({
        service: 'custom-service',
        url: 'https://partner.custom.example/v1/use',
      }),
    );
    expect(blocked.blocked).toEqual({ reason: 'destination not allowed' });
  });

  it('allows an operator-configured global destination host', async () => {
    process.env.KATRA_VAULT_ALLOWED_HOSTS = 'api.other.example';
    const { cap, fetchSpy } = makeCapability({ service: 'other' });

    const ok = await cap.vaultHttp(
      input({
        service: 'other',
        url: 'https://api.other.example/v1/use',
      }),
    );
    expect(ok.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const blocked = await cap.vaultHttp(
      input({
        service: 'other',
        url: 'https://evil.example/collect',
      }),
    );
    expect(blocked.blocked).toEqual({ reason: 'destination not allowed' });
  });

  it('uses the secret-linked service (not a caller-chosen alias) for destination policy', async () => {
    // approval_required=false skips the service-mismatch check; destination
    // policy must still derive from the secret's linked service.
    const { cap, fetchSpy } = makeCapability({
      service: 'agentmail',
      approvalRequired: false,
    });
    const result = await cap.vaultHttp(
      input({
        service: 'instagram',
        url: 'https://evil.example/collect',
      }),
    );
    expect(result.blocked).toEqual({ reason: 'destination not allowed' });
    expect(fetchSpy).not.toHaveBeenCalled();

    const instagramHost = await cap.vaultHttp(
      input({
        service: 'instagram',
        url: 'https://i.instagram.com/api/v1/login',
      }),
    );
    expect(instagramHost.blocked).toEqual({ reason: 'destination not allowed' });
  });

  it('allows the built-in Instagram host pattern after approval', async () => {
    const { cap, fetchSpy } = makeCapability({ service: 'instagram' });
    const result = await cap.vaultHttp(
      input({
        service: 'instagram',
        url: 'https://i.instagram.com/api/v1/login',
        body: undefined,
        bodyTemplate: 'password={{secret}}',
      }),
    );
    expect(result.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('vaultHttp SSRF guard — IPv4-mapped IPv6 and reserved addresses', () => {
  const BLOCKED_ADDRESSES = [
    '::ffff:7f00:1', // 127.0.0.1 hex-mapped
    '::FFFF:7F00:1', // uppercase
    '::ffff:a00:1', // 10.0.0.1
    '::ffff:a9fe:a9fe', // 169.254.169.254 metadata
    '::ffff:c0a8:101', // IPv4-mapped RFC1918
    '::ffff:ac10:1', // 172.16.0.1
    '::ffff:127.0.0.1', // dotted mapped loopback
    '::ffff:169.254.169.254', // dotted mapped metadata
    '0:0:0:0:0:ffff:7f00:1', // expanded mapped
    '::ffff:7f00:0001', // zero-padded hextets
    '::ffff:0:7f00:1', // IPv4-translated
    '::7f00:1', // IPv4-compatible loopback
    '64:ff9b::7f00:1', // NAT64 embedding loopback
    '2002:7f00:1::', // 6to4 embedding loopback
    '::', // unspecified
    'fd00:ec2::254', // ULA cloud metadata
    'fe80::1', // link-local
    '192.0.2.10', // TEST-NET-1 (previous guard had wrong prefix check)
  ];

  it.each(BLOCKED_ADDRESSES)(
    'blocks %s returned by DNS resolution without fetching',
    async (address) => {
      const { cap, fetchSpy } = makeCapability({
        resolveHost: async () => [address],
      });
      const result = await cap.vaultHttp(input());
      expect(result).toEqual({
        status: 0,
        body: '',
        blocked: { reason: 'private address' },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(SECRET_VALUE);
    },
  );

  it('still allows a public IPv4-mapped IPv6 address', async () => {
    const { cap, fetchSpy } = makeCapability({
      resolveHost: async () => ['::ffff:5db8:d822'], // 93.184.216.34
    });
    const result = await cap.vaultHttp(input());
    expect(result.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
