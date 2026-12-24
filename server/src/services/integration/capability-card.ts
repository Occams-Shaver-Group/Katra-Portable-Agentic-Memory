/**
 * Capability Card — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/llm/capability-card.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 */

export * from '../../kernel/llm/capability-card.js';
