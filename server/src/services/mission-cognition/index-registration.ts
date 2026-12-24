/**
 * Mission-cognition index-provider registration (F1.6).
 *
 * Registers the cognitive control plane's index setup with the kernel
 * index-provider registry, so `runDatabaseMigrations` creates those indexes
 * without the kernel importing service modules. Gated on
 * `COGNITIVE_CONTROL_ENABLED` (default off): when the plane is off nothing is
 * registered and the provider never runs.
 */
import type { Db } from 'mongodb';
import {
  listRegisteredIndexProviders,
  registerIndexProvider,
} from '../../kernel/bootstrap/index-bootstrap.js';
import { ensureMissionCognitionIndexes } from './collections.js';
import { cognitiveControlMode } from './index.js';

export const MISSION_COGNITION_INDEX_PROVIDER = 'mission-cognition';

/**
 * Register the mission-cognition index provider when cognitive control is
 * enabled. Returns true when the provider is registered, false when the plane
 * is off. Registration is deduped by name by the registry, so repeated calls
 * replace the provider in place instead of adding another entry.
 */
export function registerMissionCognitionIndexProvider(): boolean {
  if (cognitiveControlMode() === 'off') {
    return false;
  }
  registerIndexProvider(MISSION_COGNITION_INDEX_PROVIDER, async (db: Db) => {
    await ensureMissionCognitionIndexes(db);
  });
  return true;
}

export function isMissionCognitionIndexProviderRegistered(): boolean {
  return listRegisteredIndexProviders().includes(MISSION_COGNITION_INDEX_PROVIDER);
}
