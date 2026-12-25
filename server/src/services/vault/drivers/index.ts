/**
 * Katra Vault per-service driver registry — compatibility shim.
 *
 * The implementation lives in the Integrations-owned vault drivers at
 * `src/services/integration/vault/drivers/index.ts` (F5.4). Re-exported here
 * so existing imports keep working and share a single module instance.
 */

export * from '../../integration/vault/drivers/index.js';
