/**
 * Katra Vault no-LLM guarantees — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/vault/denylist.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 */

export * from '../../kernel/vault/denylist.js';
