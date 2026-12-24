/**
 * Content hash utils — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/util/content-hash-utils.ts`. Re-exported here so existing imports
 * keep working and share a single module instance.
 */

export * from '../../kernel/util/content-hash-utils.js';
