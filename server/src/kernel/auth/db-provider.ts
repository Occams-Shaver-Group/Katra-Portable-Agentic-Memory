/**
 * Database accessor seam for kernel auth stores.
 *
 * Kernel modules may not import the database layer directly; they default to
 * the kernel platform connection. The legacy service shims wire the legacy
 * `database/connection.js` facade in at load time, so deployments (and test
 * doubles mocking that path) keep intercepting the same stores.
 */

import type { Db } from 'mongodb';
import { get_database as platform_get_database } from '../platform/connection.js';

type DatabaseProvider = () => Db;

let provider: DatabaseProvider = platform_get_database;

export function set_database_provider(next: DatabaseProvider): void {
  provider = next;
}

export function get_database(): Db {
  return provider();
}
