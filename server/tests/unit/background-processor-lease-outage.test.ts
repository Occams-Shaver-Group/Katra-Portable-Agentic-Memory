/**
 * Unit tests — F6.7 Redis outage in the background processor.
 *
 * When the processing lease cannot be acquired, the event must stay queued:
 *  - Redis unavailable (null client) → event is NOT marked processed, a
 *    warning says extraction stalled, and the cycle does not report success;
 *  - lease held by another instance → event is NOT marked processed and the
 *    cycle logs that another instance is processing it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Hermetic: point the advisory event rail at a dead port.
process.env.REDIS_URL = 'redis://127.0.0.1:6399';

const redisMock = vi.hoisted(() => ({
  get_redis_client: vi.fn(),
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: redisMock.get_redis_client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: redisMock.get_redis_client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';

const FAKE_DB = new FakeDb();

import { MemoryManager } from '../../src/services/memory/memory-manager.js';
import { BackgroundProcessor } from '../../src/services/processing/background-processor.js';

const EVENT_ID = 'ev_outage_1';
const SESSION_ID = 'session_outage_1';
const CONTENT_HASH = 'h1';
const LOCK_KEY = `processing:${SESSION_ID}:${CONTENT_HASH}`;

class FakeRedisClient {
  store = new Map<string, { value: string; ttl: number | null }>();
  failSet = false;
  failEval = false;

  async set(key: string, value: string, options?: { NX?: boolean; EX?: number }) {
    if (this.failSet) throw new Error('redis down');
    if (options?.NX && this.store.has(key)) return null;
    this.store.set(key, { value, ttl: options?.EX ?? null });
    return 'OK';
  }

  async eval(script: string, options: { keys?: string[]; arguments?: string[] }) {
    if (this.failEval) throw new Error('redis eval down');
    const key = (options?.keys ?? [])[0];
    const token = (options?.arguments ?? [])[0];
    const entry = this.store.get(key);
    if (script.includes('EXPIRE')) {
      if (entry && entry.value === token) return 1;
      return 0;
    }
    if (script.includes('DEL')) {
      if (entry && entry.value === token) {
        this.store.delete(key);
        return 1;
      }
      return 0;
    }
    throw new Error(`unexpected script: ${script}`);
  }
}

function seedUnprocessedEvent(): void {
  FAKE_DB.collection('episodic_events').docs.push({
    id: EVENT_ID,
    user_id: 'operator',
    session_id: SESSION_ID,
    timestamp: new Date().toISOString(),
    content: { message: 'a message that must stay queued' },
    event_type: 'conversation',
    content_hash: CONTENT_HASH,
    idempotency_key: 'k1',
    metadata: {},
  });
}

function eventDoc(): Record<string, any> {
  const doc = FAKE_DB.collection('episodic_events').docs.find((d) => d.id === EVENT_ID);
  if (!doc) throw new Error('seeded event missing');
  return doc;
}

function loggedMessages(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map((call) => call.map(String).join(' '));
}

describe('background processor processing-lease outage (F6.7)', () => {
  beforeEach(() => {
    FAKE_DB.reset();
    redisMock.get_redis_client.mockReset();
    seedUnprocessedEvent();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the event queued and warns when Redis is unavailable', async () => {
    redisMock.get_redis_client.mockResolvedValue(null);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const mem = MemoryManager.get_instance();
    const proc = BackgroundProcessor.get_instance();

    await proc.processUnprocessedEvents();

    const doc = eventDoc();
    expect(doc.metadata.processed).not.toBe(true);
    expect(doc.metadata.processed_at).toBeUndefined();
    expect(await mem.count_unprocessed_events()).toBe(1);

    const warnings = loggedMessages(warnSpy);
    const stalled = warnings.find((msg) => msg.includes('Extraction stalled'));
    expect(stalled).toBeDefined();
    expect(stalled).toContain('Redis unavailable');

    const logs = loggedMessages(logSpy);
    expect(logs.some((msg) => msg.includes('Background processing: 1 full'))).toBe(false);
  });

  it('keeps the event queued when another instance holds the processing lease', async () => {
    const client = new FakeRedisClient();
    client.store.set(LOCK_KEY, { value: 'foreign-token', ttl: 600 });
    redisMock.get_redis_client.mockResolvedValue(client);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mem = MemoryManager.get_instance();
    const proc = BackgroundProcessor.get_instance();

    await proc.processUnprocessedEvents();

    const doc = eventDoc();
    expect(doc.metadata.processed).not.toBe(true);
    expect(doc.metadata.processed_at).toBeUndefined();
    expect(await mem.count_unprocessed_events()).toBe(1);

    const logs = loggedMessages(logSpy);
    expect(logs.some((msg) => msg.includes('already being processed by another instance'))).toBe(
      true,
    );
    expect(logs.some((msg) => msg.includes('Background processing: 1 full'))).toBe(false);
    expect(loggedMessages(warnSpy).some((msg) => msg.includes('Extraction stalled'))).toBe(false);

    // The foreign lease is left untouched.
    expect(client.store.get(LOCK_KEY)?.value).toBe('foreign-token');
    expect(client.store.get(LOCK_KEY)?.ttl).toBe(600);
  });
});
