/**
 * Authority types — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/authority/types.ts`. Re-exported here so existing imports keep
 * working and share a single module instance.
 */

export * from '../../kernel/authority/types.js';
