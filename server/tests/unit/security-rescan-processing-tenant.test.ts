/**
 * Security rescan regressions — tenant-service update mass assignment:
 *  - plan must be a known plan (enum validation on create and update)
 *  - settings keys are whitelisted and bounded by the plan ceiling; unknown
 *    keys are dropped; quotas cannot be escalated above the plan
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ db: null as any }));

vi.mock('mongodb', () => ({
  MongoClient: class {
    constructor(_uri: string, _opts?: unknown) {}
    db(_name: string) {
      return h.db;
    }
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.db !== null,
  connect_to_mongodb: async () => h.db,
  close_connection: async () => {},
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { createTenant, updateTenant, getTenant } from '../../src/kernel/tenant/tenant-service.js';

const fake = new FakeDb();
h.db = fake.asDb();

const baseTenant = {
  tenant_id: 'tnt_1',
  name: 'Acme',
  email: 'acme@example.com',
  api_key_hash: 'hash-1',
  api_key_prefix: 'katra_abc',
  database_name: 'katra_tnt_1',
  plan: 'free',
  active: true,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  settings: { max_collections: 10, max_storage_mb: 100, max_users: 1 },
  usage: { storage_bytes: 0, event_count: 0, last_active: null },
};

beforeEach(() => {
  process.env.MONGODB_URI = 'mongodb://localhost:27017';
  fake.reset();
  fake.collection('tenants').docs.push(structuredClone(baseTenant));
});

describe('tenant-service update settings mass assignment', () => {
  it('drops unknown keys and clamps quotas to the plan ceiling', async () => {
    const updated = await updateTenant('tnt_1', {
      settings: {
        max_collections: 99999,
        max_storage_mb: 5,
        max_users: 500,
        injected: 'yes',
      } as any,
    });
    expect(updated).not.toBeNull();
    expect(updated!.settings).toEqual({
      max_collections: 10,
      max_storage_mb: 5,
      max_users: 1,
    });
    expect(Object.keys(updated!.settings).sort()).toEqual(
      ['max_collections', 'max_storage_mb', 'max_users']);
    expect((updated as any).injected).toBeUndefined();
  });

  it('rejects an unknown plan and leaves the tenant unchanged', async () => {
    await expect(
      updateTenant('tnt_1', { plan: 'unlimited' as any }),
    ).rejects.toThrow(/Invalid tenant plan/);
    const after = await getTenant('tnt_1');
    expect(after!.plan).toBe('free');
    expect(after!.settings).toEqual(baseTenant.settings);
  });

  it('bounds settings overrides by the new plan when the plan changes', async () => {
    const updated = await updateTenant('tnt_1', {
      plan: 'pro',
      settings: { max_users: 999, max_collections: 7 } as any,
    });
    expect(updated!.plan).toBe('pro');
    expect(updated!.settings).toEqual({
      max_collections: 7,
      max_storage_mb: 1024,
      max_users: 10,
    });
  });

  it('rejects non-positive or non-integer quota values', async () => {
    await expect(
      updateTenant('tnt_1', { settings: { max_users: 0 } as any }),
    ).rejects.toThrow(/Invalid tenant setting/);
    await expect(
      updateTenant('tnt_1', { settings: { max_storage_mb: 10.5 } as any }),
    ).rejects.toThrow(/Invalid tenant setting/);
    const after = await getTenant('tnt_1');
    expect(after!.settings).toEqual(baseTenant.settings);
  });

  it('rejects an unknown plan on createTenant', async () => {
    await expect(
      createTenant({ name: 'Bad', email: 'bad@example.com', plan: 'gold' as any }),
    ).rejects.toThrow(/Invalid tenant plan/);
  });
});
