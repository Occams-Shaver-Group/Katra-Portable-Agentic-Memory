/**
 * Katra API Key Manager — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/auth/api-key-manager.ts`. Re-exported here so existing imports
 * keep working and share a single module instance.
 */

export * from '../kernel/auth/api-key-manager.js';
