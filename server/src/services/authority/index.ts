/**
 * Authority service — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/authority/index.ts`. Re-exported here so existing imports keep
 * working and share a single module instance.
 */

export * from '../../kernel/authority/index.js';
