/**
 * F4.10 — the kernel authority module is the SINGLE owner of mission-control
 * authority capping and idea-verification authority checks (K26).
 *
 * Mission control must resolve declared classes through the kernel's
 * `resolveEffectiveClass` (not a hand-rolled `authorityCap`), both on
 * `create_mission_v2` and `create_cognitive_work_item`. Idea verification must
 * derive its ranking/permission helpers from the kernel's `moreRestrictive`
 * (no duplicated rank table) while keeping its exported names and semantics.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

process.env.REDIS_URL = 'redis://127.0.0.1:6399';
process.env.COGNITIVE_CONTROL_ENABLED = 'write';

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { handleCognitiveTool, dispatchSchedulerTool } from '../../src/services/mission-cognition/mcp-tools.js';
import { authorityRank, authorityPermits } from '../../src/services/processing/idea-verification-service.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const FAKE_DB = new FakeDb();
const trusted: CallerIdentity = { user_id: 'agent-a', trusted: true };
const untrusted: CallerIdentity = { user_id: 'client-agent', trusted: false };

function txt(result: { type: string; text: string }[]): string {
  return result.map(r => r.text).join('\n');
}

beforeEach(() => {
  process.env.COGNITIVE_CONTROL_ENABLED = 'write';
  process.env.COGNITIVE_SCHEDULER_MODE = 'shadow';
});

afterEach(() => {
  FAKE_DB.reset();
  delete process.env.COGNITIVE_SCHEDULER_MODE;
});

async function createMission(caller: CallerIdentity, authorityClass?: 'A' | 'B' | 'C'): Promise<string> {
  const args: Record<string, unknown> = {
    title: 'Authority single-owner mission',
    success_criteria: ['authority resolved'],
  };
  if (authorityClass !== undefined) args.authority_class = authorityClass;
  const created = await handleCognitiveTool('create_mission_v2', args, caller);
  const missionId = (txt(created).match(/`(ms_[^`]+)`/) ?? [])[1];
  expect(missionId).toBeTruthy();
  return missionId;
}

function storedMission(missionId: string): Record<string, any> {
  const doc = FAKE_DB.collection('mission_states').docs.find(d => d.mission_id === missionId);
  expect(doc).toBeTruthy();
  return doc as Record<string, any>;
}

async function queueWorkItem(
  caller: CallerIdentity,
  missionId: string,
  authorityClass?: 'A' | 'B' | 'C',
): Promise<Record<string, any>> {
  const args: Record<string, unknown> = {
    mission_id: missionId,
    description: 'probe the queue once',
  };
  if (authorityClass !== undefined) args.authority_class = authorityClass;
  const res = await dispatchSchedulerTool('create_cognitive_work_item', args, caller);
  expect(txt(res)).toContain('Work item queued');
  const item = FAKE_DB.collection('cognitive_work_items').docs
    .filter(d => d.mission_id === missionId)
    .at(-1);
  expect(item).toBeTruthy();
  return item as Record<string, any>;
}

describe('idea-verification authority helpers (kernel-derived)', () => {
  it('authorityRank ranks A=3, B=2, C=1 and 0 for anything else', () => {
    expect(authorityRank('A')).toBe(3);
    expect(authorityRank('B')).toBe(2);
    expect(authorityRank('C')).toBe(1);
    expect(authorityRank('D')).toBe(0);
    expect(authorityRank('')).toBe(0);
    expect(authorityRank(null)).toBe(0);
    expect(authorityRank(undefined)).toBe(0);
    expect(authorityRank(3)).toBe(0);
    expect(authorityRank({})).toBe(0);
  });

  it('authorityPermits matches the full 3×3 truth table (A permits A/B/C; B permits B/C; C permits C)', () => {
    const table: Record<'A' | 'B' | 'C', Record<'A' | 'B' | 'C', boolean>> = {
      A: { A: true, B: true, C: true },
      B: { A: false, B: true, C: true },
      C: { A: false, B: false, C: true },
    };
    for (const have of ['A', 'B', 'C'] as const) {
      for (const need of ['A', 'B', 'C'] as const) {
        expect(authorityPermits(have, need), `have=${have} need=${need}`).toBe(table[have][need]);
      }
    }
  });

  it('authorityPermits refuses values that are not authority classes', () => {
    expect(authorityPermits('D', 'C')).toBe(false);
    expect(authorityPermits('A', 'D')).toBe(false);
    expect(authorityPermits('unknown', 'A')).toBe(false);
    expect(authorityPermits('A', '')).toBe(false);
    expect(authorityPermits('', '')).toBe(false);
    expect(authorityPermits(null, 'C')).toBe(false);
    expect(authorityPermits('A', undefined)).toBe(false);
    expect(authorityPermits(undefined, undefined)).toBe(false);
  });
});

describe('mission control resolves declared authority through the kernel', () => {
  it('create_mission_v2 caps an untrusted caller declaring A at B in the stored mission', async () => {
    const missionId = await createMission(untrusted, 'A');
    expect(storedMission(missionId).authority_class).toBe('B');
  });

  it('create_mission_v2 stores A when a trusted caller declares A', async () => {
    const missionId = await createMission(trusted, 'A');
    expect(storedMission(missionId).authority_class).toBe('A');
  });

  it('create_mission_v2 leaves a trusted caller declaring B or C unchanged', async () => {
    const bMission = await createMission(trusted, 'B');
    expect(storedMission(bMission).authority_class).toBe('B');
    const cMission = await createMission(trusted, 'C');
    expect(storedMission(cMission).authority_class).toBe('C');
  });

  it('create_mission_v2 leaves an untrusted caller at C when it declares C', async () => {
    const missionId = await createMission(untrusted, 'C');
    expect(storedMission(missionId).authority_class).toBe('C');
  });

  it('create_mission_v2 defaults an omitted authority_class to B for trusted and untrusted callers', async () => {
    const trustedMission = await createMission(trusted);
    expect(storedMission(trustedMission).authority_class).toBe('B');
    const untrustedMission = await createMission(untrusted);
    expect(storedMission(untrustedMission).authority_class).toBe('B');
  });

  it('create_cognitive_work_item caps an untrusted caller declaring A at B in the stored item', async () => {
    const missionId = await createMission(untrusted);
    const item = await queueWorkItem(untrusted, missionId, 'A');
    expect(item.authority_class).toBe('B');
  });

  it('create_cognitive_work_item stores A when a trusted caller declares A', async () => {
    const missionId = await createMission(trusted);
    const item = await queueWorkItem(trusted, missionId, 'A');
    expect(item.authority_class).toBe('A');
  });

  it('create_cognitive_work_item defaults an omitted authority_class to B', async () => {
    const trustedMission = await createMission(trusted);
    expect((await queueWorkItem(trusted, trustedMission)).authority_class).toBe('B');
    const untrustedMission = await createMission(untrusted);
    expect((await queueWorkItem(untrusted, untrustedMission)).authority_class).toBe('B');
  });
});

describe('source-level single-owner guards', () => {
  it('mission-cognition/mcp-tools.ts imports resolveEffectiveClass from the kernel and has no authorityCap', () => {
    const src = readFileSync('src/services/mission-cognition/mcp-tools.ts', 'utf-8');
    expect(src).toMatch(/import\s*\{[^}]*\bresolveEffectiveClass\b[^}]*\}\s*from\s*['"][^'"]*kernel\/authority\/index\.js['"]/);
    expect(src).not.toContain('authorityCap');
  });

  it('idea-verification-service.ts imports moreRestrictive from the kernel and has no AUTHORITY_RANK table', () => {
    const src = readFileSync('src/services/processing/idea-verification-service.ts', 'utf-8');
    expect(src).toMatch(/import\s*\{[^}]*\bmoreRestrictive\b[^}]*\}\s*from\s*['"][^'"]*kernel\/authority\/index\.js['"]/);
    expect(src).not.toContain('AUTHORITY_RANK = { A: 3');
    expect(src).not.toMatch(/A:\s*3\s*,\s*B:\s*2\s*,\s*C:\s*1/);
  });
});
