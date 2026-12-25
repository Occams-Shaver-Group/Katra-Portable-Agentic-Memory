/**
 * Katra Vault AgentMail driver — compatibility shim.
 *
 * The implementation lives in the Integrations-owned vault drivers at
 * `src/services/integration/vault/drivers/agentmail.ts` (F5.4). Re-exported
 * here so existing imports keep working and share a single module instance.
 */

export * from '../../integration/vault/drivers/agentmail.js';
