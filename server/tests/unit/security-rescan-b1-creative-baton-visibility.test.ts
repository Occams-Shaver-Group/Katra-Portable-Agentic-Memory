/**
 * Security rescan regression tests — creative baton mission visibility:
 *  - own mission visible to its owner
 *  - mission shared to the team scope (non-empty shared_id) visible to other
 *    identities — the documented Katra team-scope model (justified nosemgrep)
 *  - another identity's private mission is denied
 *  - trusted callers see all missions
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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
import { dispatchCreativeBatonTool } from '../../src/services/processing/creative-baton-tools.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const here = dirname(fileURLToPath(import.meta.url));
const sources = join(here, '../../src/services/processing/creative-baton-tools.ts');

const ALICE: CallerIdentity = { user_id: 'alice', trusted: false };
const BOB: CallerIdentity = { user_id: 'bob', trusted: false };
const OPERATOR: CallerIdentity = { user_id: 'operator', trusted: true };

function textOf(result: Array<{ type: string; text: string }>): string {
  return result.map((block) => block.text).join('\n');
}

let db: FakeDb;

beforeEach(() => {
  db = new FakeDb();
  holder.db = db;
  process.env.FOCUSED_IMAGINATION = '1';
  delete process.env.CREATIVE_BATON_PROMOTION;
  db.collection('mission_states').docs.push(
    { mission_id: 'm-own', owner_id: 'alice' },
    { mission_id: 'm-private', owner_id: 'alice' },
    { mission_id: 'm-shared', owner_id: 'alice', shared_id: 'my-team' },
    { mission_id: 'm-blank-shared', owner_id: 'alice', shared_id: '   ' },
  );
});

afterEach(() => {
  delete process.env.FOCUSED_IMAGINATION;
  delete process.env.CREATIVE_BATON_PROMOTION;
});

describe('creative-baton canViewMission visibility', () => {
  it('allows the owner and denies another identity for an unshared mission', async () => {
    const own = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-own' },
      ALICE,
    );
    expect(textOf(own as any)).not.toContain('Not authorized');

    const other = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-own' },
      BOB,
    );
    expect(textOf(other as any)).toContain('Not authorized');

    const privateMission = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-private' },
      BOB,
    );
    expect(textOf(privateMission as any)).toContain('Not authorized');
  });

  it('treats a non-empty shared_id as team visibility, but not a blank/malformed one', async () => {
    const shared = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-shared' },
      BOB,
    );
    expect(textOf(shared as any)).not.toContain('Not authorized');

    const blank = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-blank-shared' },
      BOB,
    );
    expect(textOf(blank as any)).toContain('Not authorized');
  });

  it('allows trusted callers to view any mission', async () => {
    const result = await dispatchCreativeBatonTool(
      'get_creative_baton',
      { mission_id: 'm-private' },
      OPERATOR,
    );
    expect(textOf(result as any)).not.toContain('Not authorized');
  });

  it('carries an evidence-backed nosemgrep suppression for the team-scope branch', () => {
    const source = readFileSync(sources, 'utf8');
    expect(source).toMatch(/\/\/ nosemgrep\b/);
    expect(source).toMatch(/shared_id is the team-scope marker/);
    expect(source).toContain("Katra's documented");
  });
});
