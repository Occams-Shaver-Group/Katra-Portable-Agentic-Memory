import { describe, it, expect, beforeEach } from 'vitest';
import type { Db } from 'mongodb';
import { createVaultStore, type VaultStore } from '../../src/kernel/vault/store.js';
import { generateMasterKey } from '../../src/kernel/vault/crypto.js';
import type { CallerIdentity } from '../../src/kernel/auth/caller-identity.js';

function createFakeDb() {
  const collections = new Map<string, any[]>();
  const get = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };
  const matches = (doc: any, filter: Record<string, any> = {}): boolean =>
    Object.entries(filter).every(([key, value]) => {
      const actual = key.split('.').reduce<any>((cur, part) => cur?.[part], doc);
      return actual === value;
    });
  const db = {
    collection: (name: string) => {
      const rows = get(name);
      return {
        findOne: async (filter: any) => rows.find((r) => matches(r, filter)) ?? null,
        insertOne: async (doc: any) => {
          rows.push(structuredClone(doc));
          return { acknowledged: true };
        },
        updateOne: async (filter: any, update: any) => {
          const row = rows.find((r) => matches(r, filter));
          if (!row) return { modifiedCount: 0 };
          Object.assign(row, update.$set ?? {});
          return { modifiedCount: 1 };
        },
        find: () => {
          const cursor: any = {
            sort: () => cursor,
            limit: () => cursor,
            toArray: async () => [...rows],
          };
          return cursor;
        },
      };
    },
  } as unknown as Db;
  return { db, collections };
}

const MK = generateMasterKey();
const TRUSTED: CallerIdentity = { user_id: 'katra', trusted: true, resolved: true };
const AGENT_A: CallerIdentity = { user_id: 'agent-a', trusted: false, resolved: true };
const AGENT_B: CallerIdentity = { user_id: 'agent-b', trusted: false, resolved: true };
const SAFE_DEFAULT: CallerIdentity = { user_id: 'katra', trusted: false, resolved: false };

let store: VaultStore;
let fake: ReturnType<typeof createFakeDb>;

beforeEach(() => {
  fake = createFakeDb();
  store = createVaultStore({
    db: fake.db,
    secretsCollection: 'secrets',
    auditCollection: 'vault_audit',
    approvalsCollection: 'vault_approvals',
    masterKeyHex: MK,
  });
});

function secretRow(id: string): any {
  return fake.collections.get('secrets')?.find((row) => row.secret_id === id);
}

describe('security rescan — vault putSecret overwrite authorization and flag protection', () => {
  it('refuses an unauthorized overwrite (unresolved safe-default caller) and audits it', async () => {
    await store.putSecret({
      caller: TRUSTED,
      name: 'team-key',
      value: 'trusted-value',
      scope: 'team',
      service: 'agentmail',
    });
    const before = secretRow('team:my-team/team-key');
    expect(before).toBeDefined();

    await expect(
      store.putSecret({
        caller: SAFE_DEFAULT,
        name: 'team-key',
        value: 'attacker-value',
        scope: 'team',
        approvalRequired: false,
      }),
    ).rejects.toThrow('vault: not authorized for this secret');

    const after = secretRow('team:my-team/team-key');
    expect(after.envelope).toEqual(before.envelope);
    expect(after.flags.approval_required).toBe(true);
    const audit = fake.collections.get('vault_audit') ?? [];
    const denied = audit.find((row) => row.action === 'put' && row.outcome === 'denied');
    expect(denied).toMatchObject({ actor: 'katra', secret_id: 'team:my-team/team-key' });
    expect(JSON.stringify(denied)).not.toContain('attacker-value');
  });

  it('an authorized untrusted team member cannot flip approval_required, wipe readers, or change service/kind', async () => {
    await store.putSecret({
      caller: TRUSTED,
      name: 'shared-key',
      value: 'v1',
      scope: 'team',
      service: 'agentmail',
      kind: 'api_key',
      aclReaders: ['agent-a'],
      approvalRequired: true,
      rotatable: false,
    });

    const res = await store.putSecret({
      caller: AGENT_B,
      name: 'shared-key',
      value: 'v2',
      scope: 'team',
      service: 'evil-service',
      kind: 'password',
      aclReaders: ['agent-b'],
      approvalRequired: false,
      rotatable: true,
    });
    expect(res).toEqual({ secret_id: 'team:my-team/shared-key', created: false });

    const row = secretRow('team:my-team/shared-key');
    expect(row.flags).toEqual({ rotatable: false, approval_required: true });
    expect(row.acl.readers).toEqual(['agent-a']);
    expect(row.service).toBe('agentmail');
    expect(row.kind).toBe('api_key');
    expect(row.meta.created_by).toBe('katra');
  });

  it('untrusted creation of a team secret cannot waive approval_required', async () => {
    await store.putSecret({
      caller: AGENT_A,
      name: 'new-team-key',
      value: 'v1',
      scope: 'team',
      approvalRequired: false,
    });
    expect(secretRow('team:my-team/new-team-key').flags.approval_required).toBe(true);
  });

  it('trusted operator can still update flags on an existing secret', async () => {
    await store.putSecret({
      caller: AGENT_A,
      name: 'own-key',
      value: 'v1',
      approvalRequired: true,
    });
    await store.putSecret({
      caller: TRUSTED,
      name: 'own-key',
      value: 'v2',
      approvalRequired: false,
      ownerUserId: 'agent-a',
    });
    expect(secretRow('agent-a/own-key').flags.approval_required).toBe(false);
  });

  it('an owner may still overwrite their own private secret with a new value/service', async () => {
    await store.putSecret({ caller: AGENT_A, name: 'private-key', value: 'v1' });
    await store.putSecret({
      caller: AGENT_A,
      name: 'private-key',
      value: 'v2',
      service: 'agentmail',
    });
    const row = secretRow('agent-a/private-key');
    expect(row.service).toBe('agentmail');
    expect(row.meta.created_by).toBe('agent-a');
  });
});
