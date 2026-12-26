# Katra Data Migrations — Operator Runbook

This runbook covers the Phase 6 data-migration framework
(`server/src/kernel/bootstrap/data-migrations.ts`), the four Phase 6 backfill
migrations, reconciliation reports, dry runs, rollback, index/TTL verification
and the hardening suites to run after a migration.

## 1. What runs at boot

`runDatabaseMigrations` (`server/src/kernel/bootstrap/migrations.ts`) runs inside
`connect_to_mongodb()` in this order:

1. Beliefs dedupe — `dedupeAgentBeliefs` collapses duplicate `agent_beliefs`
   rows before unique indexes are built.
2. Index initialisation — `initializeMemorySystemIndexes` builds every
   `MEMORY_SYSTEM_INDEXES` declaration.
3. Scope defaults — `migrateMemoryScopeDefaults` seeds the `memory_scope`
   setting when absent.
4. Registered index providers (including mission-cognition when
   `COGNITIVE_CONTROL_ENABLED` is not `off`).
5. Registered data migrations — `runRegisteredDataMigrations(db)`.

The four Phase 6 data migrations are registered in
`server/src/composition/bootstrap.ts` **before** `connect_to_mongodb()`:

| Migration id | Source → target | Module |
|---|---|---|
| `knowledge-graph-backfill` | `memory_nodes` → `knowledge_nodes`, `memory_edges` → `knowledge_relationships` | `server/src/services/memory/knowledge-graph-migration.ts` |
| `scope-data-backfill` | `system_settings` `memory_scope` + unscoped memory docs | `server/src/services/memory/scope-data-migration.ts` |
| `legacy-mission-backfill` | `memory_missions` → `mission_states` | `server/src/services/mission-cognition/legacy-mission-migration.ts` |
| `salience-input-backfill` | `episodic_events` → `salience_inputs` | `server/src/services/processing/salience-data-migration.ts` |

Each applied migration gets one ledger row in the `data_migrations` collection
(`_id` = migration id, `applied_at`, and the reconciliation `report`). Every
document a migration mutates is captured first in `migration_snapshots`
(`_id` = `<migration id>:<collection>:<doc_id>`, `doc` = the original). A
migration with a ledger row is skipped on later boots (apply-once).

**Kill switch.** `KATRA_DISABLE_DATA_MIGRATIONS=1` or
`KATRA_DISABLE_DATA_MIGRATIONS=true` makes `runRegisteredDataMigrations` do
nothing: no migration runs, no ledger row is written and the ledger is left
untouched. Unset it and restart (or run a script) to apply.

## 2. Reconciliation reports

Every migration returns a `MigrationReport` of shape
`{ scanned, migrated, skipped, conflicts, details }`. The report is stored on
its `data_migrations` ledger row as `report` (and returned in the
`entries[].report` of `runRegisteredDataMigrations` / the `report` of
`reverseRegisteredDataMigration`).

What `conflicts` means per migration:

- **`knowledge-graph-backfill`** — a legacy node or edge whose id/triple
  collides with an existing native doc (or a legacy row missing its `_id`, and
  for edges missing `source`/`target`/`relationship`). Native docs are never
  overwritten; a colliding doc already carrying this migration's own
  provenance is skipped, not conflicted.
- **`legacy-mission-backfill`** — a legacy doc with no resolvable mission id. A
  legacy id whose `mission_id` already exists in `mission_states` is skipped
  (never overwritten); `details.inserted_ids` lists the inserted mission ids.
- **`scope-data-backfill`** — a doc without `_id` (the `memory_scope` settings
  doc or a scope-carrying memory doc). The report's `details.collections`
  carries per-collection counts plus `details.settings`.
- **`salience-input-backfill`** — an event missing a usable `user_id`, or a
  `persistSalienceInput` failure. `details.inserted_ids` lists the inserted
  `input_id`s; `details.truncated` / `details.persist_failures` break down the
  skip/conflict causes.

**Invariant.** For the graph, mission and scope migrations every scanned
document is accounted for exactly once:
`scanned === migrated + skipped + conflicts`. For
`salience-input-backfill`, `scanned` counts the selected (newest-100 per
identity) candidates, so `migrated + conflicts === scanned` while `skipped`
counts older events beyond the ring.

## 3. Dry run before applying

Build first (`npm run build` in `server/`), then run a script from the `server/`
directory against the compiled `build/` output. A dry run executes the
migration logic and prints the same reconciliation reports but writes nothing —
no data changes, no ledger row, no snapshot.

```js
// dry-run-migrations.mjs — run from server/: node dry-run-migrations.mjs
import { MongoClient } from 'mongodb';
import { runRegisteredDataMigrations } from './build/kernel/bootstrap/data-migrations.js';
import { registerKnowledgeGraphDataMigration } from './build/services/memory/knowledge-graph-migration.js';
import { registerScopeDataMigration } from './build/services/memory/scope-data-migration.js';
import { registerLegacyMissionDataMigration } from './build/services/mission-cognition/legacy-mission-migration.js';
import { registerSalienceDataMigration } from './build/services/processing/salience-data-migration.js';

registerKnowledgeGraphDataMigration();
registerScopeDataMigration();
registerLegacyMissionDataMigration();
registerSalienceDataMigration();

// Connect with a plain MongoClient — do NOT call connect_to_mongodb():
// it runs runDatabaseMigrations on connect (index bootstrap + every registered
// data migration, without dryRun), which would APPLY the migrations instead of
// previewing them.
const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(process.env.DATABASE_NAME || 'katra');

const result = await runRegisteredDataMigrations(db, {
  dryRun: true,
  // Omit `only` to preview all four; or narrow to one id, e.g.:
  only: ['knowledge-graph-backfill'],
});
console.log(JSON.stringify(result, null, 2));
await client.close();
process.exit(0);
```

`runDatabaseMigrations` (`build/kernel/bootstrap/migrations.js`) — and
`connect_to_mongodb()`, which calls it — is the real boot runner and applies
registered migrations without `dryRun` after index providers and scope defaults;
do not use it as a preview. To apply for real, rerun the same script without
`dryRun` (and without `only` to apply all pending migrations), or restart the
server with `KATRA_DISABLE_DATA_MIGRATIONS` unset.

## 4. Rollback (reverse) steps

Reverse one migration at a time by id:

```js
const result = await reverseRegisteredDataMigration(db, 'legacy-mission-backfill');
console.log(result);
// { id, status: 'reverted' | 'not-applied' | 'failed', report?, snapshotsRestored, error? }
```

`reverseRegisteredDataMigration(db, id)` (`build/kernel/bootstrap/data-migrations.js`)
runs the migration's `reverse` hook, restores every snapshot original captured
in `migration_snapshots`, deletes the snapshot rows and deletes the ledger row.
It returns `not-applied` when no ledger row exists and `failed` (leaving
ledger/snapshots intact) when the reverse hook throws.

What each reverse does:

- **`knowledge-graph-backfill`** — deletes only provenance-tagged unified docs:
  `knowledge_nodes` with `legacy_source: 'memory_nodes'` and
  `knowledge_relationships` with `legacy_source: 'memory_edges'`. Native docs
  are untouched and legacy `memory_nodes` / `memory_edges` are never deleted by
  the migration.
- **`legacy-mission-backfill`** — deletes the `mission_states` rows whose
  `mission_id` is in the ledger's `report.details.inserted_ids`.
- **`salience-input-backfill`** — deletes the `salience_inputs` rows whose
  `input_id` is in the ledger's `report.details.inserted_ids`.
- **`scope-data-backfill`** — has no custom `reverse`; the framework restores
  every original captured by `ctx.snapshot`: the `system_settings`
  `memory_scope` doc and every attributed memory doc (removing the added
  `user_id`).

**Order.** Reverse in reverse-dependency order. The four are independent, so
salience → scope → mission → graph is fine.

**Verify.** After each reverse, check the same reconciliation counts: the
migration's ledger row is gone, its snapshots are gone, provenance-tagged docs /
`inserted_ids` rows are gone, and any restored original matches its
pre-migration shape. A fully reversed migration has no ledger row, so it is
re-applied automatically on the next boot (or the next
`runRegisteredDataMigrations` run).

## 5. Index/TTL verification

Run and rely on `tests/unit/migration-build-index-ttl.test.ts`:

- every `MEMORY_SYSTEM_INDEXES` declaration builds through
  `runDatabaseMigrations` → `initializeMemorySystemIndexes`, keeps its declared
  name, unique/key and TTL, validates clean, and is idempotent on a second boot;
- the mission-cognition index provider builds its declared indexes when the
  plane is enabled and registers nothing when it is `off`;
- the two mission-cognition TTL indexes are `me_ttl` on `mission_events` and
  `cb_ttl` on `cognitive_batons`, both on `_expires_at` with
  `expireAfterSeconds: 0`;
- unique keys include `mission_states.mission_id`,
  `mission_state_versions.(mission_id, version)`, `epistemic_entries.entry_id`,
  `state_deltas.delta_id`, `state_deltas.idempotency_key`,
  `cognitive_batons.baton_id`, `cognitive_work_items.work_item_id`,
  `agent_cognitive_profiles.agent_id`, `scheduler_decisions`, `trigger_evaluations`,
  `trigger_sweeps`, `activation_ledger`, `skill_evolution` and `skill_registry`
  keys — and each mission event carries its `mission_events.event_id` on the
  rail;
- the end-to-end reversible migration cycle applies all four migrations, is
  idempotent on a second boot, reverses cleanly and re-applies after rollback.

## 6. Hardening suites to run after a migration

From `server/`:

```bash
npx vitest run tests/unit/migration-build-index-ttl.test.ts tests/unit/data-migrations-framework.test.ts tests/unit/knowledge-graph-migration.test.ts tests/unit/legacy-mission-migration.test.ts tests/unit/scope-salience-migration.test.ts tests/security/auth-scope-tenant-integration.test.ts tests/unit/scheduler-leader-election.test.ts tests/unit/background-processor-lease-outage.test.ts tests/unit/retrieval-parity.test.ts tests/unit/feature-gate-matrix.test.ts
```

- `data-migrations-framework` — registry, ledger apply-once, `only`, dry-run,
  failure isolation, snapshots, reverse, the
  `KATRA_DISABLE_DATA_MIGRATIONS` kill switch and boot wiring.
- `knowledge-graph-migration`, `legacy-mission-migration`,
  `scope-salience-migration` — per-migration reconciliation, conflicts,
  idempotency and reverse.
- `auth-scope-tenant-integration` — real caller auth across identities and
  multi-tenant databases; legacy memory-route endpoints pinned with
  `resolveUserId()`.
- `scheduler-leader-election`, `background-processor-lease-outage` — opt-in
  `startRegisteredLoops({ leaderLease })` + `getLeaderLeaseStatus()`,
  fail-closed on unavailable Redis.
- `retrieval-parity` — `vector_search` applies `MIN_VECTOR_COSINE` like
  `search_memories`.
- `feature-gate-matrix` — every configuration gate's parse and off/on effect.

Also run `npm run typecheck` and `npm run lint:boundaries` in `server/`.

## 7. Known baseline

The pre-existing failing test `tests/unit/imagination-baseline-fixture.test.ts`
(1 test) is unrelated to migrations. Every other unit and security test must
pass (`npx vitest run tests/unit/ tests/security/` should report only that one
failed file / one failed test).

## Phase 7 cutover & rollback switches

The Phase 7 cutovers are runtime switches — there is no code change to revert.
Each switch restores the pre-cutover behaviour:

- `KATRA_STRICT_SCOPE=0` — restore the legacy `DEFAULT_USER_ID` scope fallback
  in `buildScopeFilter`; strict mode is otherwise fail-closed with
  `ScopeViolationError`.
- `KATRA_DISABLE_LEADER_LEASE=1` — restore single-process scheduler start
  without a leader lease (default boot holds the `katra:scheduler:leader`
  lease; `KATRA_SCHEDULER_LEASE_KEY` and `KATRA_SCHEDULER_LEASE_TTL_SECONDS`
  override the key and TTL).
- `KATRA_DISABLE_DECAY_MAINTENANCE=1` — disable the `memory-maintenance`
  scheduler loop (decay maintenance is otherwise run by the leader replica).
- `KATRA_DISABLE_SCHEDULERS=1` — disable every scheduler loop.
- `KATRA_DISABLE_DATA_MIGRATIONS=1` — skip registered data migrations at boot.

The legacy graph writer is retired: `SemanticMemoryService` writes to the
unified `knowledge_nodes` / `knowledge_relationships` collections, and legacy
`memory_nodes` / `memory_edges` are read-only historical data. Existing legacy
documents are copied by the `knowledge-graph-backfill` data migration (with the
`knowledge-graph-dual-read.ts` adapter covering unmigrated reads for
`explore_graph`); to undo that backfill, roll back with
`reverseRegisteredDataMigration(db, 'knowledge-graph-backfill')` as in the
rollback section above.

After a Phase 7 cutover, run the Phase 7 hardening suites plus the Phase 6
suites from `server/`:

```bash
npx vitest run tests/unit/strict-scope-gate.test.ts tests/unit/runtime-leader-lease.test.ts tests/unit/memory-maintenance-loop.test.ts tests/unit/legacy-graph-writer-retired.test.ts tests/unit/migration-build-index-ttl.test.ts tests/unit/data-migrations-framework.test.ts tests/unit/knowledge-graph-migration.test.ts tests/unit/legacy-mission-migration.test.ts tests/unit/scope-salience-migration.test.ts tests/security/auth-scope-tenant-integration.test.ts tests/unit/scheduler-leader-election.test.ts tests/unit/background-processor-lease-outage.test.ts tests/unit/retrieval-parity.test.ts tests/unit/feature-gate-matrix.test.ts
```

- `strict-scope-gate` — `KATRA_STRICT_SCOPE` default-on and the
  `ScopeViolationError` fail-closed branches of `buildScopeFilter`.
- `runtime-leader-lease` — `startRuntime()` passes `leaderLease` in the default
  boot and `/health` reports `scheduler: { loops, leader }`.
- `memory-maintenance-loop` — the `memory-maintenance` loop start/stop,
  `KATRA_DISABLE_DECAY_MAINTENANCE`, and leader-only execution.
- `legacy-graph-writer-retired` — the unified graph is the only graph write
  target and `memory_nodes` / `memory_edges` are read-only historical data.
- Phase 6 suites — `migration-build-index-ttl`, `data-migrations-framework`,
  `knowledge-graph-migration`, `legacy-mission-migration`,
  `scope-salience-migration`, `auth-scope-tenant-integration`,
  `scheduler-leader-election`, `background-processor-lease-outage`,
  `retrieval-parity`, `feature-gate-matrix`.

Also run `npm run typecheck` and `npm run lint:boundaries` in `server/`.
