import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FakeDb } from '../helpers/fake-mongo.js';
import {
  IndexManager,
  MEMORY_SYSTEM_INDEXES,
  initializeMemorySystemIndexes,
} from '../../src/kernel/bootstrap/index-management.js';
import {
  get_llm_config_from_db,
  save_llm_config_to_db,
} from '../../src/kernel/llm/llm-service.js';
import { set_database_provider } from '../../src/kernel/auth/db-provider.js';

const ENV_KEYS = [
  'KATRA_LLM_CONFIG_ENCRYPTION_KEY',
  'KATRA_VAULT_MASTER_KEY',
  'KATRA_CONFIG_ENCRYPTION_KEY',
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
] as const;

let savedEnv: Map<string, string | undefined>;

beforeEach(() => {
  savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe('security: boot-time index reconciliation preserves unique security indexes', () => {
  it('repairs only the conflicting index and never drops valid/extra indexes', async () => {
    const db = new FakeDb();

    // Pre-create every declared index validly.
    for (const [collectionName, definitions] of Object.entries(MEMORY_SYSTEM_INDEXES)) {
      for (const definition of definitions) {
        await db.collection(collectionName).createIndex(definition.keys, definition.options);
      }
    }
    // Turn the agent_beliefs unique index into a non-unique look-alike.
    const beliefs = db.collection('agent_beliefs');
    const beliefIndex = beliefs.createdIndexes.find(
      (index) => index.name === 'user_entity_proposition_unique',
    )!;
    beliefIndex.unique = false;

    // An extra, undeclared index must not be dropped either.
    await db.collection('episodic_events').createIndex({ legacy_field: 1 }, { name: 'legacy_extra' });

    const authSessions = db.collection('auth_sessions');
    const authDropSpy = vi.spyOn(authSessions, 'dropIndex');
    const quiet = ['log', 'warn', 'error'].map((level) =>
      vi.spyOn(console, level as 'log').mockImplementation(() => {}),
    );
    try {
      await initializeMemorySystemIndexes(db.asDb());
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }

    expect(authDropSpy).not.toHaveBeenCalled();
    expect(
      (await authSessions.indexes()).find((index) => index.name === 'identity_last_counter'),
    ).toEqual(
      expect.objectContaining({
        name: 'identity_last_counter',
        unique: true,
        key: { identity: 1, last_counter: 1 },
      }),
    );
    expect(
      (await beliefs.indexes()).find((index) => index.name === 'user_entity_proposition_unique'),
    ).toEqual(
      expect.objectContaining({
        name: 'user_entity_proposition_unique',
        unique: true,
        key: { user_id: 1, entity_name: 1, proposition: 1 },
      }),
    );
    expect(
      (await db.collection('episodic_events').indexes()).some(
        (index) => index.name === 'legacy_extra',
      ),
    ).toBe(true);
    expect((await new IndexManager(db.asDb()).validateIndexes()).valid).toBe(true);
  });
});

describe('security: LLM config API key is not persisted in plaintext', () => {
  const config = {
    provider: 'openai',
    api_key: 'sk-super-secret-provider-key',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o',
  };

  it('encrypts the key at rest when a server secret is configured and decrypts on read', async () => {
    const fake = new FakeDb();
    set_database_provider(() => fake.asDb() as any);
    process.env.KATRA_VAULT_MASTER_KEY = 'a'.repeat(64);

    await save_llm_config_to_db(config as any);

    const doc = fake.collection('system_settings').docs.find((d) => d.key === 'llm_config')!;
    expect(doc).toBeTruthy();
    expect(JSON.stringify(doc)).not.toContain(config.api_key);
    expect(doc.value.api_key).toBeUndefined();
    expect(doc.value.api_key_enc).toBeTruthy();

    const read = await get_llm_config_from_db();
    expect(read).toEqual(config);
  });

  it('never stores plaintext without a secret and resolves the key from env on read', async () => {
    const fake = new FakeDb();
    set_database_provider(() => fake.asDb() as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.OPENAI_API_KEY = 'env-provider-key';

    await save_llm_config_to_db(config as any);

    const doc = fake.collection('system_settings').docs.find((d) => d.key === 'llm_config')!;
    expect(JSON.stringify(doc)).not.toContain(config.api_key);
    expect(doc.value.api_key).toBeUndefined();
    expect(doc.value.api_key_enc).toBeUndefined();

    const read = await get_llm_config_from_db();
    expect(read?.api_key).toBe('env-provider-key');
  });
});
