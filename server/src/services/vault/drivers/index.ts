/**
 * Katra Vault per-service driver registry — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/vault/drivers/index.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 */

export * from '../../../kernel/vault/drivers/index.js';
