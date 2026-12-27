/**
 * Security rescan regression tests — episodic event manager:
 *  - duplicate-update metadata merge strips server-owned fields
 *  - getSessionEvents scopes by caller and only honors explicit userId for
 *    trusted callers (no cross-user session read)
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  existing: null as any,
  updates: [] as Array<{ filter: any; update: any }>,
  finds: [] as any[],
  findOnes: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      findOne: async (filter: any) => {
        state.findOnes.push(filter);
        return state.existing;
      },
      updateOne: async (filter: any, update: any) => {
        state.updates.push({ filter, update });
        return { acknowledged: true };
      },
      find: (filter: any) => {
        state.finds.push(filter);
        const cursor: any = {
          sort: () => cursor,
          limit: () => cursor,
          toArray: async () => [],
        };
        return cursor;
      },
      insertOne: async () => ({ acknowledged: true }),
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
}));

import { EpisodicEventManager } from '../../src/services/memory/episodic-event-manager.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

beforeEach(() => {
  state.existing = null;
  state.updates = [];
  state.finds = [];
  state.findOnes = [];
});

describe('EpisodicEventManager duplicate update — metadata sanitization', () => {
  it('does not let a duplicate submission overwrite server-owned metadata', async () => {
    const originalEmotional = { valence: 0.4, arousal: 0.2, caution: false, priority: 'normal', decayResistant: false };
    const originalLastAccess = new Date('2026-01-01T00:00:00.000Z');
    state.existing = {
      _id: 'evt-1',
      id: 'event_existing',
      user_id: 'alice',
      session_id: 'sess-1',
      event_type: 'message',
      content: { message: 'hello' },
      content_hash: 'hash',
      metadata: {
        processed: false,
        created_at: new Date('2025-12-01T00:00:00.000Z'),
        updated_at: new Date('2025-12-02T00:00:00.000Z'),
        source: 'original-source',
        access_count: 2,
        cascade_depth: 1,
        processing_version: 1,
        duplicate_prevention_applied: ['enhanced_content_hash'],
        terminal_failure: false,
        retrieval_strength: 0.9,
        decay_exponent: 0.5,
        emotional_tags: originalEmotional,
        last_accessed_at: originalLastAccess,
      },
    };

    const manager = new EpisodicEventManager();
    try {
      const result = await manager.createEvent({
        user_id: 'alice',
        session_id: 'sess-1',
        event_type: 'message',
        content: { message: 'hello' },
        metadata: {
          processed: true,
          source: 'attacker-source',
          processing_version: 99,
          cascade_depth: 42,
          terminal_failure: true,
          retrieval_strength: 0.01,
          decay_exponent: 9,
          emotional_tags: { valence: -1, arousal: 1, caution: true, priority: 'high', decayResistant: true },
          last_accessed_at: new Date('1999-01-01T00:00:00.000Z'),
          access_count: 999,
          processed_at: new Date('1999-01-01T00:00:00.000Z'),
          processing_failed: true,
          affect: { fake: true },
          tags: ['safe-tag'],
        },
      });

      expect(result.was_duplicate).toBe(true);
      expect(result.action_taken).toBe('updated_metadata');
      expect(state.updates).toHaveLength(1);
      const metadata = state.updates[0].update.$set.metadata;

      expect(metadata.processed).toBe(false);
      expect(metadata.source).toBe('original-source');
      expect(metadata.processing_version).toBe(1);
      expect(metadata.cascade_depth).toBe(1);
      expect(metadata.terminal_failure).toBe(false);
      expect(metadata.retrieval_strength).toBe(0.9);
      expect(metadata.decay_exponent).toBe(0.5);
      expect(metadata.emotional_tags).toEqual(originalEmotional);
      expect(metadata.last_accessed_at).toEqual(originalLastAccess);
      expect(metadata.access_count).toBe(3);
      expect(metadata.processed_at).toBeUndefined();
      expect(metadata.processing_failed).toBeUndefined();
      expect(metadata.affect).toBeUndefined();

      // Safe caller metadata still lands, and server bookkeeping is updated.
      expect(metadata.tags).toEqual(['safe-tag']);
      expect(metadata.duplicate_prevention_applied).toEqual([
        'enhanced_content_hash',
        'content_hash_match',
      ]);
      expect(metadata.updated_at).toBeInstanceOf(Date);
    } finally {
      manager.destroy();
    }
  });
});

describe('EpisodicEventManager.getSessionEvents — trust-gated user scoping', () => {
  it('pins untrusted callers to their own user_id even when an explicit userId is supplied', async () => {
    const manager = new EpisodicEventManager();
    try {
      await runWithCaller({ user_id: 'alice', trusted: false }, () =>
        manager.getSessionEvents('sess-1', 10, 'bob'),
      );
      expect(state.finds[0]).toEqual({ session_id: 'sess-1', user_id: 'alice' });

      await runWithCaller({ user_id: 'operator', trusted: true }, () =>
        manager.getSessionEvents('sess-1', 10, 'bob'),
      );
      expect(state.finds[1]).toEqual({ session_id: 'sess-1', user_id: 'bob' });
    } finally {
      manager.destroy();
    }
  });
});
