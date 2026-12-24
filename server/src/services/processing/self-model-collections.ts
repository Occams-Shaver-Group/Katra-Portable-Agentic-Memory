/**
 * Self-model collections — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/bootstrap/self-model-collections.ts`. Re-exported here so
 * existing imports keep working and share a single module instance.
 */

export * from '../../kernel/bootstrap/self-model-collections.js';
