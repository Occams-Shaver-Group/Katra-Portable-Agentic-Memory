/**
 * Shared vector ranking — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/embedding/vector-ranking.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 */

export * from '../../kernel/embedding/vector-ranking.js';
