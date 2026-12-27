import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findOne: vi.fn(),
  updateOne: vi.fn(),
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      findOne: (filter: any) => h.findOne(filter),
      updateOne: (filter: any, update: any, opts: any) => h.updateOne(filter, update, opts),
    }),
  }),
  is_database_connected: () => true,
}));

import { EmotionalContextService } from '../../src/services/orchestration/orchestration-services.js';
import {
  PersonalityAccessError,
  effectivePersonalityConfig,
  sanitizePersonalityPatch,
  updatePersonalityConfig,
} from '../../src/services/orchestration/personality-config-service.js';
import { profile } from '../../src/services/orchestration/personality-profiles.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { FakeDb } from '../helpers/fake-mongo.js';

beforeEach(() => {
  h.findOne.mockReset();
  h.updateOne.mockReset();
  delete process.env.PER_IDENTITY_PERSONALITY;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('security: EmotionalContextService regex escaping and user scoping', () => {
  it('escapes regex metacharacters and scopes reads by caller, ignoring untrusted userId input', async () => {
    h.findOne.mockResolvedValue(null);
    const svc = EmotionalContextService.get_instance();

    await runWithCaller({ user_id: 'agent-a', trusted: false }, () =>
      svc.getEmotionalContext('a.*', 'victim-user'),
    );

    expect(h.findOne).toHaveBeenCalledTimes(1);
    const filter = h.findOne.mock.calls[0][0];
    expect(filter.user_id).toBe('agent-a');
    expect(JSON.stringify(filter)).not.toContain('victim-user');
    expect(filter.name.$regex).toBe('^a\\.\\*$');
    expect(filter.name.$options).toBe('i');
  });

  it('upserts within the caller user_id (no cross-user overwrite)', async () => {
    h.updateOne.mockResolvedValue({ acknowledged: true });
    const svc = EmotionalContextService.get_instance();

    await runWithCaller({ user_id: 'agent-a', trusted: false }, () =>
      svc.updateEmotionalResponse('Alice', { emotion: 'happy', intensity: 0.5 }, 'victim-user'),
    );

    expect(h.updateOne).toHaveBeenCalledTimes(1);
    const [filter, update, opts] = h.updateOne.mock.calls[0];
    expect(filter.user_id).toBe('agent-a');
    expect(filter.name).toBe('Alice');
    expect(JSON.stringify(filter)).not.toContain('victim-user');
    expect(update.$setOnInsert.user_id).toBe('agent-a');
    expect(opts.upsert).toBe(true);
    expect(opts.collation).toEqual({ locale: 'en', strength: 2 });
  });
});

describe('security: personality prototype-chain and legacy global writes', () => {
  it('rejects prototype-chain profile names in the sanitizer and lookup', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'valueOf']) {
      const result = sanitizePersonalityPatch({ personality: name });
      expect(result.ok, name).toBe(false);
      expect(profile(name).name).toBe('balanced');
    }
  });

  it('falls back to balanced when a stored profile is a prototype member', () => {
    const effective = effectivePersonalityConfig({
      user_id: 'agent-a',
      profile: 'constructor',
      source_weights: {},
      scoring: {},
      max_context_tokens: null,
      version: 0,
      origin: 'legacy',
      updated_at: null,
      learning_policy: {} as any,
      bounds: {} as any,
    });
    expect(effective.profile).toBe('balanced');
  });

  it('refuses untrusted writes to the shared legacy global record when the flag is off', async () => {
    const fake = new FakeDb();
    const patch = { personality: 'analyst', source_weights: {}, scoring: {} };

    await expect(
      updatePersonalityConfig(fake.asDb(), 'agent-a', patch, { user_id: 'agent-a', trusted: false }),
    ).rejects.toBeInstanceOf(PersonalityAccessError);
    expect(fake.collection('system_settings').docs).toHaveLength(0);

    const resolved = await updatePersonalityConfig(fake.asDb(), 'agent-a', patch, {
      user_id: 'operator',
      trusted: true,
    });
    expect(resolved.origin).toBe('legacy');
    expect(fake.collection('system_settings').docs).toHaveLength(1);
  });
});
