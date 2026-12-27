/**
 * Security rescan regression tests: epistemic-ledger supersession is scoped
 * to the new entry's mission (no cross-mission state tampering).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { EpistemicLedgerService } from '../../src/services/mission-cognition/epistemic-ledger-service.js';

let fake: FakeDb;
let ledger: EpistemicLedgerService;

function draft(missionId: string, statement: string, supersedes?: string): any {
  return {
    schema_version: '1.0',
    mission_id: missionId,
    entry_type: 'claim',
    statement,
    status: 'accepted',
    author_id: 'agent-a',
    confidence: 0.8,
    ...(supersedes ? { supersedes } : {}),
  };
}

beforeEach(() => {
  fake = new FakeDb();
  h.db = fake.asDb();
  ledger = new EpistemicLedgerService(fake.asDb());
});

afterEach(() => {
  fake.reset();
});

describe('EpistemicLedgerService — mission-scoped supersession', () => {
  it('refuses to supersede an entry that belongs to another mission and leaves it unchanged', async () => {
    const victim = await ledger.appendEntry(draft('m_a', 'victim claim'));

    await expect(
      ledger.appendEntry(draft('m_b', 'tampering claim', victim.entry_id)),
    ).rejects.toThrow(/supersedes target not found/);

    const stored = await ledger.getEntry(victim.entry_id);
    expect(stored?.status).toBe('accepted');
    expect(fake.collection('epistemic_entries').docs.filter((d: any) => d.mission_id === 'm_b')).toHaveLength(0);
  });

  it('allows supersession within the same mission', async () => {
    const target = await ledger.appendEntry(draft('m_a', 'old claim'));
    const correction = await ledger.appendEntry(draft('m_a', 'corrected claim', target.entry_id));

    expect(correction.supersedes).toBe(target.entry_id);
    expect((await ledger.getEntry(target.entry_id))?.status).toBe('superseded');
    expect(correction.status).toBe('accepted');
  });

  it('supersede() rejects a cross-mission target', async () => {
    const target = await ledger.appendEntry(draft('m_a', 'old claim'));
    await expect(
      ledger.supersede(target.entry_id, draft('m_b', 'cross-mission correction')),
    ).rejects.toThrow(/another mission/);
    expect((await ledger.getEntry(target.entry_id))?.status).toBe('accepted');
  });
});
