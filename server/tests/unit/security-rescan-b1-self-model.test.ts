/**
 * Security rescan regression tests — SelfModelService identity validation:
 *  - getIdentityKernel / generateMindWander / recordSelfNarrative /
 *    generateGoalDirectedMindWander reject missing or non-string identities
 *    (including MongoDB operator objects) before any query or write
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const holder = vi.hoisted(() => ({ db: null as any }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => holder.db,
  is_database_connected: () => holder.db !== null,
  connect_to_mongodb: async () => {},
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { SelfModelService } from '../../src/services/processing/self-model-service.js';

const db = new FakeDb();
holder.db = db;
const service = SelfModelService.get_instance();

beforeEach(() => {
  db.reset();
});

const BAD_IDENTITIES: unknown[] = [
  '',
  '   ',
  undefined,
  null,
  { $ne: '' },
  ['alice'],
];

describe('SelfModelService — identity validation on previously unvalidated methods', () => {
  it.each(BAD_IDENTITIES)('getIdentityKernel rejects invalid userId %j without querying', async (bad) => {
    await expect(service.getIdentityKernel(bad as string)).rejects.toThrow(/requires a user_id/);
    expect(db.collection('philosophical_insights').docs).toEqual([]);
  });

  it.each(BAD_IDENTITIES)('generateMindWander rejects invalid userId %j without querying', async (bad) => {
    await expect(service.generateMindWander(bad as string)).rejects.toThrow(/requires a user_id/);
    expect(db.collection('knowledge_nodes').docs).toEqual([]);
    expect(db.collection('episodic_events').docs).toEqual([]);
  });

  it.each(BAD_IDENTITIES)('recordSelfNarrative rejects invalid userId %j without writing', async (bad) => {
    await expect(service.recordSelfNarrative(bad as string, 'thought')).rejects.toThrow(/requires a user_id/);
    expect(db.collection('episodic_events').docs).toEqual([]);
  });

  it.each(BAD_IDENTITIES)('generateGoalDirectedMindWander rejects invalid userId %j without querying', async (bad) => {
    await expect(service.generateGoalDirectedMindWander(bad as string, ['goal'])).rejects.toThrow(/requires a user_id/);
    expect(db.collection('knowledge_nodes').docs).toEqual([]);
    expect(db.collection('episodic_events').docs).toEqual([]);
  });

  it('valid identities still work and are trimmed', async () => {
    db.collection('knowledge_nodes').docs.push({
      id: 'n1',
      user_id: 'alice',
      properties: { name: 'Node One' },
    });
    const kernel = await service.getIdentityKernel(' alice ');
    expect(kernel.insights).toEqual([]);
    await service.recordSelfNarrative('alice', 'a thought');
    expect(db.collection('episodic_events').docs[0].user_id).toBe('alice');
  });
});
