/**
 * Security tests: vault TOTP re-enrollment proof of possession and bounded
 * verification failure lockout (service + REST).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const holder = vi.hoisted(() => ({ db: null as any }));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => holder.db,
  is_database_connected: () => holder.db !== null,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => holder.db,
  is_database_connected: () => holder.db !== null,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

import { createAuthService } from '../../src/kernel/vault/auth.js';
import { create_auth_routes } from '../../src/routes/vault-routes.js';
import { totpCode } from '../../src/services/vault/totp.js';
import { runWithCaller } from '../../src/utils/caller-identity.js';
import type { CallerIdentity } from '../../src/utils/caller-identity.js';

const BASE_T = 1_800_000_000; // seconds, divisible by 30
const MINUTE_MS = 60_000;

const OPERATOR: CallerIdentity = { user_id: 'katra', trusted: true };

function createFakeStore() {
  const values = new Map<string, string>();
  const store = {
    async getSecretMeta(_caller: CallerIdentity, secretId: string) {
      return values.has(secretId) ? ({ secret_id: secretId, name: 'auth-totp' } as any) : null;
    },
    async openSecretValue(_caller: CallerIdentity, secretId: string) {
      if (!values.has(secretId)) throw new Error('vault: secret not found');
      return values.get(secretId)!;
    },
    async putSecret(input: any) {
      const owner = input.ownerUserId ?? input.caller.user_id;
      const secretId = `${owner}/${input.name}`;
      const created = !values.has(secretId);
      values.set(secretId, input.value);
      return { secret_id: secretId, created };
    },
  };
  return { values, store: store as any };
}

function createFakeDb() {
  const sessions: any[] = [];
  const audit: any[] = [];

  const matches = (doc: any, filter: Record<string, any> = {}): boolean =>
    Object.entries(filter).every(([key, value]) => {
      if (value && typeof value === 'object' && '$regex' in value) {
        const re = new RegExp(value.$regex, value.$options || '');
        return typeof doc[key] === 'string' && re.test(doc[key]);
      }
      return doc[key] === value;
    });

  const cursor = (rows: any[]) => {
    let list = rows;
    const c: any = {
      sort: () => c,
      limit: (n: number) => {
        list = list.slice(0, n);
        return c;
      },
      project: () => c,
      toArray: async () => list,
    };
    return c;
  };

  const sessionsCol = {
    createIndex: async () => 'identity_last_counter',
    listIndexes: () => ({ toArray: async () => [] }),
    insertOne: async (doc: any) => {
      if (
        doc.kind === 'session' &&
        doc.last_counter !== undefined &&
        sessions.some(
          (s) => s.kind === 'session' && s.identity === doc.identity && s.last_counter === doc.last_counter,
        )
      ) {
        const err: any = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      sessions.push({ ...doc });
      return { acknowledged: true };
    },
    findOne: async (filter: any) => sessions.find((s) => matches(s, filter)) ?? null,
    find: (filter: any = {}) => cursor(sessions.filter((s) => matches(s, filter))),
    updateMany: async (filter: any, update: any) => {
      let modifiedCount = 0;
      for (const row of sessions) {
        if (matches(row, filter)) {
          Object.assign(row, update.$set ?? {});
          modifiedCount++;
        }
      }
      return { modifiedCount };
    },
  };

  const auditCol = {
    insertOne: async (doc: any) => {
      audit.push({ ...doc });
      return { acknowledged: true };
    },
  };

  const db: any = {
    collection: (name: string) => {
      if (name === 'auth_sessions') return sessionsCol;
      if (name === 'vault_audit') return auditCol;
      return { findOne: async () => null, insertOne: async () => ({ acknowledged: true }) };
    },
  };

  return { db, sessions, audit };
}

let clockMs: number;
let fakeDb: ReturnType<typeof createFakeDb>;
let fakeStore: ReturnType<typeof createFakeStore>;
let svc: ReturnType<typeof createAuthService>;

beforeEach(() => {
  clockMs = BASE_T * 1000;
  fakeDb = createFakeDb();
  fakeStore = createFakeStore();
  holder.db = fakeDb.db;
  svc = createAuthService({
    store: fakeStore.store,
    db: fakeDb.db,
    now: () => clockMs,
  });
});

function secretOf(uri: string): string {
  return new URL(uri).searchParams.get('secret') ?? '';
}

describe('TOTP re-enrollment requires proof of the existing factor', () => {
  it('service: first enrollment succeeds, re-enrollment requires a valid current code', async () => {
    const first = await svc.enrollTotp({ caller: OPERATOR, identity: 'agent-r' });
    expect(first.enrolled).toBe(true);
    const secret1 = secretOf(first.otpauth_uri!);
    expect(fakeStore.values.get('agent-r/auth-totp')).toBe(secret1);

    const missing = await svc.enrollTotp({ caller: OPERATOR, identity: 'agent-r' });
    expect(missing.enrolled).toBe(false);
    expect(missing.reason).toBe('current TOTP code required');
    expect(fakeStore.values.get('agent-r/auth-totp')).toBe(secret1);

    const wrong = await svc.enrollTotp({
      caller: OPERATOR,
      identity: 'agent-r',
      totpCode: '000000',
    });
    expect(wrong.enrolled).toBe(false);
    expect(wrong.reason).toBe('invalid TOTP code');
    expect(fakeStore.values.get('agent-r/auth-totp')).toBe(secret1);

    const good = await svc.enrollTotp({
      caller: OPERATOR,
      identity: 'agent-r',
      totpCode: totpCode(secret1, { time: BASE_T }),
    });
    expect(good.enrolled).toBe(true);
    const secret2 = secretOf(good.otpauth_uri!);
    expect(secret2).not.toBe(secret1);
    expect(fakeStore.values.get('agent-r/auth-totp')).toBe(secret2);
  });

  it('REST: POST /enroll-totp forwards totp_code for re-enrollment', async () => {
    const app = new Hono();
    app.route('/api/v1/auth', create_auth_routes({ authService: svc }));
    const post = (body: unknown) =>
      runWithCaller(OPERATOR, () =>
        app.request('http://localhost/api/v1/auth/enroll-totp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );

    const firstRes = await post({ identity: 'agent-rest' });
    expect(firstRes.status).toBe(201);
    const secret1 = secretOf((await firstRes.json()).otpauth_uri);

    const denied = await post({ identity: 'agent-rest' });
    expect(denied.status).toBe(403);
    expect((await denied.json()).error).toBe('current TOTP code required');

    const reenrolled = await post({
      identity: 'agent-rest',
      totp_code: totpCode(secret1, { time: BASE_T }),
    });
    expect(reenrolled.status).toBe(201);
    const secret2 = secretOf((await reenrolled.json()).otpauth_uri);
    expect(secret2).not.toBe(secret1);
  });
});

describe('TOTP session issuance — bounded rate limiting/lockout', () => {
  it('locks an identity after 5 failed codes and refuses even a valid code until lockout expires', async () => {
    const AGENT: CallerIdentity = { user_id: 'agent-lock', trusted: false };
    const enrolled = await svc.enrollTotp({ caller: OPERATOR, identity: 'agent-lock' });
    expect(enrolled.enrolled).toBe(true);
    const secret = secretOf(enrolled.otpauth_uri!);
    const correct = totpCode(secret, { time: BASE_T });
    const wrong = correct === '000000' ? '000001' : '000000';

    for (let i = 0; i < 5; i++) {
      const attempt = await svc.issueSession({
        caller: AGENT,
        identity: 'agent-lock',
        totpCode: wrong,
      });
      expect(attempt.issued).toBe(false);
      expect(attempt.reason).toBe('invalid TOTP code');
    }
    expect(fakeDb.sessions).toHaveLength(0);

    const locked = await svc.issueSession({
      caller: AGENT,
      identity: 'agent-lock',
      totpCode: correct,
    });
    expect(locked).toEqual({
      issued: false,
      token: null,
      expires_at: null,
      reason: 'too many attempts',
    });
    expect(
      fakeDb.audit.some((row: any) => row.action === 'session_issue' && row.error === 'too many attempts'),
    ).toBe(true);

    // Still locked 4 minutes later.
    clockMs = BASE_T * 1000 + 4 * MINUTE_MS;
    const stillLocked = await svc.issueSession({
      caller: AGENT,
      identity: 'agent-lock',
      totpCode: totpCode(secret, { time: clockMs / 1000 }),
    });
    expect(stillLocked.reason).toBe('too many attempts');

    // After the 5-minute lockout window a fresh valid code succeeds.
    clockMs = BASE_T * 1000 + 6 * MINUTE_MS;
    const newTime = clockMs / 1000;
    const recovered = await svc.issueSession({
      caller: AGENT,
      identity: 'agent-lock',
      totpCode: totpCode(secret, { time: newTime }),
    });
    expect(recovered.issued).toBe(true);
    expect(fakeDb.sessions).toHaveLength(1);
  });

  it('REST: POST /session refuses a locked identity with 403 too many attempts', async () => {
    const AGENT: CallerIdentity = { user_id: 'agent-rest-lock', trusted: false };
    const enrolled = await svc.enrollTotp({ caller: OPERATOR, identity: 'agent-rest-lock' });
    const secret = secretOf(enrolled.otpauth_uri!);
    const correct = totpCode(secret, { time: BASE_T });
    const wrong = correct === '000000' ? '000001' : '000000';

    const app = new Hono();
    app.route('/api/v1/auth', create_auth_routes({ authService: svc }));
    const post = (body: unknown) =>
      runWithCaller(AGENT, () =>
        app.request('http://localhost/api/v1/auth/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      );

    for (let i = 0; i < 5; i++) {
      const res = await post({ identity: 'agent-rest-lock', totp_code: wrong });
      expect(res.status).toBe(403);
    }
    const locked = await post({ identity: 'agent-rest-lock', totp_code: correct });
    expect(locked.status).toBe(403);
    expect((await locked.json()).error).toBe('too many attempts');
  });
});
