import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ObjectId } from 'mongodb';

const h = vi.hoisted(() => ({
  inserts: [] as any[],
  calls: [] as Array<{ collection: string; op: string; filter: any }>,
  scopeCalls: [] as Array<string | undefined>,
  fact: null as any,
  facts: [] as any[],
  sourceEvent: null as any,
  contextEvents: [] as any[],
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  buildScopeFilter: async (userId?: string) => {
    h.scopeCalls.push(userId);
    return { user_id: userId ?? '__missing__' };
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => ({
      findOne: async (filter: any) => {
        h.calls.push({ collection: name, op: 'findOne', filter });
        if (name === 'semantic_facts') {
          return h.fact && filter?.user_id === h.fact.user_id ? h.fact : null;
        }
        if (name === 'episodic_events') {
          return h.sourceEvent && filter?.user_id === h.sourceEvent.user_id
            ? h.sourceEvent
            : null;
        }
        return null;
      },
      find: (filter: any) => {
        h.calls.push({ collection: name, op: 'find', filter });
        const cursor: any = {
          sort: () => cursor,
          limit: () => cursor,
          toArray: async () =>
            name === 'semantic_facts' ? h.facts : h.contextEvents,
        };
        return cursor;
      },
      countDocuments: async (filter: any) => {
        h.calls.push({ collection: name, op: 'countDocuments', filter });
        return 3;
      },
      insertOne: async (doc: any) => {
        h.inserts.push(doc);
        return { insertedId: { toString: () => 'inserted-id' } };
      },
      updateOne: async () => ({ modifiedCount: 1 }),
    }),
  }),
}));

import { MemoryManager } from '../../src/services/memory/memory-manager.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const manager = MemoryManager.get_instance();

beforeEach(() => {
  h.inserts.length = 0;
  h.calls.length = 0;
  h.scopeCalls.length = 0;
  h.fact = null;
  h.facts = [];
  h.sourceEvent = null;
  h.contextEvents = [];
});

describe('security rescan — MemoryManager.store_event metadata injection', () => {
  it('strips internal pipeline/provenance metadata and server-managed top-level fields', async () => {
    await manager.store_event({
      id: 'client-id',
      _id: 'client-object-id',
      proposition_key: 'forged-proposition',
      occurrences: 99,
      user_id: 'u1',
      session_id: 's1',
      event_type: 'conversation',
      content: { message: 'hello' },
      metadata: {
        source: 'extraction',
        tags: ['ok'],
        custom_field: 'keep',
        processed: true,
        terminal_failure: true,
        terminal_failure_at: new Date(),
        processing_failed: true,
        processing_error: 'forged',
        processing_attempts: 99,
        auto_journaled: true,
        derived_facts: ['forged-fact-id'],
        duplicate_prevention_applied: ['forged'],
        has_derived_content: true,
        last_processed: new Date(),
        retrieval_strength: 999,
        decay_exponent: 0,
        access_count: 999,
        cascade_depth: 42,
        processing_version: 99,
      },
    } as any);

    expect(h.inserts).toHaveLength(1);
    const doc = h.inserts[0];
    expect(doc.metadata).toEqual({
      source: 'extraction',
      tags: ['ok'],
      custom_field: 'keep',
      processed: false,
    });
    expect(doc.id).not.toBe('client-id');
    expect(doc._id).toBeUndefined();
    expect(doc.proposition_key).toBeUndefined();
    expect(doc.occurrences).toBeUndefined();
  });
});

describe('security rescan — fact lineage helpers are caller-scoped', () => {
  it('get_fact_lineage scopes every query to the resolved caller (untrusted cannot widen)', async () => {
    const factId = new ObjectId().toHexString();
    h.fact = {
      _id: new ObjectId(factId),
      user_id: 'alice',
      metadata: { extraction_context: { source_event_id: 'evt-1' } },
    };
    h.sourceEvent = {
      id: 'evt-1',
      user_id: 'alice',
      session_id: 'sess-1',
      timestamp: new Date('2026-01-01T00:00:00Z'),
    };
    h.contextEvents = [h.sourceEvent];

    const result = await runWithCaller(
      { user_id: 'alice', trusted: false, resolved: true },
      () => manager.get_fact_lineage(factId, 'bob'),
    );

    expect(result).not.toBeNull();
    expect(h.scopeCalls).toEqual(['alice']);
    expect(h.calls.length).toBeGreaterThanOrEqual(5);
    for (const call of h.calls) {
      expect(call.filter, `${call.collection}.${call.op}`).toMatchObject({ user_id: 'alice' });
    }
  });

  it('get_event_derived_facts scopes both the event and derived-fact lookup', async () => {
    const factId = new ObjectId().toHexString();
    h.sourceEvent = {
      id: 'evt-1',
      user_id: 'alice',
      metadata: { derived_facts: [factId], processed: true },
    };
    h.facts = [{ _id: new ObjectId(factId), user_id: 'alice' }];

    const result = await runWithCaller(
      { user_id: 'alice', trusted: false, resolved: true },
      () => manager.get_event_derived_facts('evt-1', 'bob'),
    );

    expect(result).not.toBeNull();
    expect(h.scopeCalls).toEqual(['alice']);
    for (const call of h.calls) {
      expect(call.filter, `${call.collection}.${call.op}`).toMatchObject({ user_id: 'alice' });
    }
  });

  it('get_facts_conversation_provenance scopes fact and source-event queries', async () => {
    const factId = new ObjectId().toHexString();
    h.facts = [
      {
        _id: new ObjectId(factId),
        user_id: 'alice',
        metadata: { extraction_context: { source_event_id: 'evt-1' } },
      },
    ];
    h.sourceEvent = {
      id: 'evt-1',
      user_id: 'alice',
      session_id: 'sess-1',
      timestamp: new Date('2026-01-01T00:00:00Z'),
    };

    const result = await runWithCaller(
      { user_id: 'alice', trusted: false, resolved: true },
      () => manager.get_facts_conversation_provenance([factId], 'bob'),
    );

    expect(result.total_sessions).toBe(1);
    expect(h.scopeCalls).toEqual(['alice']);
    for (const call of h.calls) {
      expect(call.filter, `${call.collection}.${call.op}`).toMatchObject({ user_id: 'alice' });
    }
  });

  it('allows a trusted caller to select a user_id scope explicitly', async () => {
    const factId = new ObjectId().toHexString();
    h.sourceEvent = {
      id: 'evt-1',
      user_id: 'bob',
      metadata: { derived_facts: [], processed: true },
    };
    h.fact = null;

    await runWithCaller(
      { user_id: 'operator', trusted: true, resolved: true },
      () => manager.get_event_derived_facts('evt-1', 'bob'),
    );

    expect(h.scopeCalls).toEqual(['bob']);
  });
});
