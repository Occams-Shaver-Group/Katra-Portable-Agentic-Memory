/**
 * Health Service — kernel-level database probes for diagnostic routes.
 *
 * Keeps the HTTP diagnostic routes free of direct persistence imports: the
 * route calls these functions instead of reaching into `get_database()` or the
 * connection modules itself. Imports only kernel modules (platform connection
 * + redis connection).
 */

import { get_database } from '../platform/connection.js';

export { is_database_connected } from '../platform/connection.js';
export { is_redis_healthy } from '../platform/redis-connection.js';

/**
 * Ping the MongoDB admin endpoint. Returns `true` when the ping succeeds and
 * `false` when obtaining the database or the ping itself fails.
 */
export async function ping_database(): Promise<boolean> {
  try {
    const db = get_database();
    await db.admin().ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe the episodic_events collection for the most recent event.
 * Returns only liveness identifiers (`_id`, `timestamp`) — never stored
 * user content, identity or session metadata. Returns `null` when the
 * collection is empty; database errors propagate to the caller's try/catch
 * so diagnostics can report the error message as before.
 */
export async function get_latest_event_probe(): Promise<{
  _id?: unknown;
  timestamp?: unknown;
} | null> {
  const db = get_database();
  return db.collection('episodic_events').findOne(
    {},
    { sort: { timestamp: -1 }, projection: { _id: 1, timestamp: 1 } },
  );
}
