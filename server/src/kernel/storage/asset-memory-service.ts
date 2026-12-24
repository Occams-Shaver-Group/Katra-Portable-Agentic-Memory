/**
 * Asset Memory Service — episodic write for uploaded assets.
 *
 * Lives in the kernel storage area because the asset REST route may import
 * kernel modules but not `services/memory` (routes -> memory is a forbidden
 * architecture boundary). The memory-domain facade re-exports this module at
 * `services/memory/asset-memory-service.ts`.
 */

import { get_database } from '../platform/connection.js';

/**
 * Insert a `file_upload` episodic event document into `episodic_events`.
 * The caller constructs the document (id, content hash, metadata) and owns
 * error handling — the route treats a failed insert as non-fatal.
 */
export async function insert_asset_upload_event(doc: Record<string, unknown>): Promise<void> {
  await get_database().collection('episodic_events').insertOne(doc);
}
