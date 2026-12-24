/**
 * Leader Lease — kernel-owned distributed lease primitives.
 *
 * A lease is acquired with SET key token NX EX ttlSeconds. The token is a
 * random UUID generated per acquire, so ownership is never tied to a PID and
 * two workers cannot mistake each other's lease for their own. Release and
 * renewal are atomic compare-and-set Lua scripts: a lease is only deleted or
 * re-expired when the caller still holds the matching token.
 *
 * Redis is advisory infrastructure here: an unavailable Redis (or any Redis
 * error) is reported as `{ acquired: false, reason: 'unavailable' }` / `false`
 * rather than thrown, so callers can distinguish "someone else holds it" from
 * "the lock service is down" and degrade truthfully.
 */

import { randomUUID } from 'crypto';
import { get_redis_client } from '../platform/redis-connection.js';

export type LockAcquireResult =
  | { acquired: true; token: string }
  | { acquired: false; reason: 'held' | 'unavailable' };

/** 2× the 300 s LLM extraction timeout. */
export const DEFAULT_LEASE_TTL_SECONDS = 600;

const RELEASE_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

const RENEW_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('EXPIRE', KEYS[1], ARGV[2])
else
  return 0
end
`;

/**
 * Acquire a lease on `key` for `ttlSeconds`.
 *
 * - `{ acquired: true, token }` — this caller owns the lease.
 * - `{ acquired: false, reason: 'held' }` — another owner holds the key.
 * - `{ acquired: false, reason: 'unavailable' }` — Redis is missing or errored.
 */
export async function tryAcquireLease(
  key: string,
  ttlSeconds: number = DEFAULT_LEASE_TTL_SECONDS,
): Promise<LockAcquireResult> {
  let client;
  try {
    client = await get_redis_client();
  } catch {
    return { acquired: false, reason: 'unavailable' };
  }
  if (!client) {
    return { acquired: false, reason: 'unavailable' };
  }

  const token = randomUUID();
  try {
    const result = await client.set(key, token, { NX: true, EX: ttlSeconds });
    if (result === 'OK') {
      return { acquired: true, token };
    }
    return { acquired: false, reason: 'held' };
  } catch {
    return { acquired: false, reason: 'unavailable' };
  }
}

/**
 * Release a lease only if the caller still owns it (atomic compare-and-delete).
 * Returns true only when the key was deleted.
 */
export async function releaseLease(key: string, token: string): Promise<boolean> {
  if (!key || !token) return false;
  try {
    const client = await get_redis_client();
    if (!client) return false;
    const deleted = await client.eval(RELEASE_LEASE_SCRIPT, {
      keys: [key],
      arguments: [token],
    });
    return Number(deleted) === 1;
  } catch {
    return false;
  }
}

/**
 * Renew a lease only if the caller still owns it (atomic compare-and-expire).
 * Returns true only when the token matched and the TTL was updated.
 */
export async function renewLease(
  key: string,
  token: string,
  ttlSeconds: number = DEFAULT_LEASE_TTL_SECONDS,
): Promise<boolean> {
  if (!key || !token) return false;
  try {
    const client = await get_redis_client();
    if (!client) return false;
    const renewed = await client.eval(RENEW_LEASE_SCRIPT, {
      keys: [key],
      arguments: [token, String(ttlSeconds)],
    });
    return Number(renewed) === 1;
  } catch {
    return false;
  }
}
