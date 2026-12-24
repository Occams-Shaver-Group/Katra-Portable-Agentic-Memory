/**
 * LLM usage ledger — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/llm/llm-usage-ledger.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 */

import { get_database } from '../../database/connection.js';
import { set_database_provider } from '../../kernel/auth/db-provider.js';

// Wire the legacy database connection path into the kernel stores so callers
// that mock `database/connection.js` keep intercepting database reads/writes.
set_database_provider(get_database);

export * from '../../kernel/llm/llm-usage-ledger.js';
