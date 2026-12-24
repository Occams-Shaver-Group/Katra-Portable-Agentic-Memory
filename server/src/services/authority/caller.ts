/**
 * Authority caller rules — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/authority/caller.ts`. Re-exported here so existing imports keep
 * working and share a single module instance.
 */

export * from '../../kernel/authority/caller.js';
