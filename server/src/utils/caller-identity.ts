/**
 * Caller Identity — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/auth/caller-identity.ts`. Re-exported here so existing imports
 * keep working and share a single module instance.
 */

export * from '../kernel/auth/caller-identity.js';
