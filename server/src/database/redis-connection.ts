/**
 * Redis connection — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/platform/redis-connection.ts`. Re-exported here so existing
 * imports keep working and share a single module instance.
 */

export * from '../kernel/platform/redis-connection.js';
