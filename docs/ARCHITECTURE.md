# Katra — Cognitive Memory Appliance for AI Agents

## Executive Summary

Katra is a self-hosted **cognitive memory appliance** — an extraction and productization of the cognitive memory system originally built inside the Katra/cognitive-memory-chat project. It provides **persistent, multi-layered memory infrastructure** for any AI agent or LLM application via the Model Context Protocol (MCP) and an admin REST API.

The memory system's agent identity is **named by its owner** — a name that
lives in the memory store rather than in code. The appliance itself is
self-hosted: `katra-server` plus MongoDB, Redis, and MinIO in a Docker stack,
with local embeddings and pluggable LLM providers.

The core insight: every agent framework (Kolega Code, OpenCode, OpenClaw, LangChain, CrewAI, AutoGen, etc.) needs memory, but most implement it poorly or not at all. Katra provides memory as a standalone service — episodic storage, semantic facts, knowledge graphs, working memory, temporal recall, and vector search — accessible through the standardized MCP protocol that any agent can consume.

---

## Architecture Analysis: What to Extract

*(Historical record of the extraction from Katra/cognitive-memory-chat. Kept for provenance; the current system is described in the sections below.)*

### Current System Topology

The cognitive-memory-chat project contains **67 TypeScript files** across backend services, routes, database, types, and MCP server. Not all of this was ported to Katra.

#### Core Memory Engine (EXTRACT)

These services form the irreducible memory system:

| Service | Purpose | Dependencies |
|---|---|---|
| `episodic-event-manager.ts` | Store/retrieve conversation events with dedup, cascade detection | MongoDB, Redis (locks) |
| `semantic-memory-service.ts` | Long-term facts with vector embeddings | MongoDB, embedding-service |
| `memory-manager.ts` | Unified memory CRUD, consolidation | MongoDB |
| `embedding-service.ts` | Local vector embeddings (@xenova/transformers, always local) | None |
| `working-memory-service.ts` | Short-term Redis-backed session state | Redis |
| `memory-synthesis-service.ts` | Derive knowledge graph nodes/edges from episodic events | MongoDB |
| `prospective-memory-service.ts` | Forward-looking intention tracking | MongoDB, LLM |
| `knowledge-graph-factory.ts` | Wires synthesis + prospective + compaction | All above |
| `content-hash-utils.ts` | Dedup hashing | None |
| `time-block-summarizer.ts` | LLM-generated time-block summaries | LLM service |
| `temporal-pattern-detector.ts` | Recurring pattern detection | MongoDB |
| `background-processor.ts` | Async pipeline: episodic → semantic extraction → knowledge graph | All above |
| `session-ingestion-service.ts` | Session log ingestion (renamed from `openclaw-ingestion`) | Episodic event manager |

#### MCP Server

`mcp-server.ts` — the MCP server, **110 registered tools** on a default deployment (cognitive control plane on in `write` mode since Phase 4; other flags off). This is the primary client interface.

#### Database Layer

| File | Purpose |
|---|---|
| `connection.ts` | MongoDB connection with pool management, fallback URI |
| `redis-connection.ts` | Redis connection with reconnection logic |
| `migrations.ts` | Index creation runner |
| `index-management.ts` | All MongoDB index definitions |

#### Types

`types/memory.ts` — all interfaces (EpisodicEvent, SemanticFact, KnowledgeNode, etc.)

#### LLM Service (pluggable)

`llm-service.ts` — provider abstraction over DeepSeek, OpenAI, Moonshot, Ollama, and any OpenAI-compatible endpoint.

#### REST API Routes

| Route file | Keep? | Why |
|---|---|---|
| `core-memory-routes.ts` | ✅ | Episodic CRUD, search, working memory |
| `recall-routes.ts` | ✅ | Temporal recall, time-block summaries |
| `knowledge-graph-routes.ts` | ✅ | Graph exploration |
| `ingestion-routes.ts` | ✅ | Session ingestion + OpenClaw adapter |
| `assets-routes.ts` | ✅ | File/asset management (MinIO/S3) |
| `diagnostic-routes.ts` | ✅ | Health checks |
| `admin-routes.ts` | ✅ | Admin operations |



#### Frontend (minimal dashboard — alpha)

The current frontend is a full chat interface. Katra ships a lightweight admin dashboard served by `katra-server` at `/dashboard/` showing:
- Memory stats (events, facts, graph nodes)
- Ingestion status
- API key management
- Health checks

---

## Katra Architecture (Current System)

### System Design

```
┌──────────────────────────────────────────────────────────────────────────┐
│                            Agent / LLM Client                            │
│                (Kolega Code, OpenCode, LangChain, custom)                │
└───────────────┬──────────────────────────────────────────┬───────────────┘
                │                                          │
         MCP Protocol                              Admin REST API
         (110 tools,                               (/api/v1/*, port 9012,
          POST-only                                 dashboard /dashboard/)
          streamable-http,
          port 3112 /mcp)
                │                                          │
┌───────────────┴──────────────────────────────────────────┴───────────────┐
│                               katra-server                               │
│                                                                          │
│┌── Composition root (composition/) ─────────────────────────────────────┐│
││ bootstrap.ts · runtime.ts · adapters/ (memory ports, bus consumers)    ││
│└────────────────────────────────────────────────────────────────────────┘│
│                                                                          │
│┌── Kernel (kernel/) ────────────────────────────────────────────────────┐│
││ auth/identity · authority · config · scheduler (registry +             ││
││ leader lease) · platform · storage · vault · llm · embedding ·         ││
││ affect · tenant · observability                                        ││
│└────────────────────────────────────────────────────────────────────────┘│
│                                                                          │
│┌── Memory Access (services/memory/) ────────────────────────────────────┐│
││ Episodic · Semantic · Knowledge Graph · Working Memory                 ││
││ strict scope policy · consolidation summary writer                     ││
│└────────────────────────────────────────────────────────────────────────┘│
│                                                                          │
│┌── Cognition & Automation ──────────────────────────────────────────────┐│
││ services/processing/ + services/mission-cognition/                     ││
││ background processor · autonomous executive · sleep/focused            ││
││ consolidation · salience attention gate · imagination cycle            ││
││ orchestrator + engine · cognitive control plane · scheduler            ││
││ pass · mission event rail + consumer · memory-maintenance loop         ││
│└────────────────────────────────────────────────────────────────────────┘│
│                                                                          │
│┌── Interaction services ────────────────────────────────────────────────┐│
││ services/infrastructure/ (embedding, LLM, consolidation bus)           ││
││ services/orchestration/ · services/code-graph/ · services/authority/   ││
││ services/integration/ (external connectors only: AGMT affect client,   ││
││ connector registry, vault capability + drivers) · services/vault/      ││
│└────────────────────────────────────────────────────────────────────────┘│
│                                                                          │
│  ┌──────────┐  ┌───────────┐  ┌───────────┐                              │
│  │ Embedding│  │    LLM    │  │   Asset   │                              │
│  │ (always  │  │  Service  │  │  Storage  │                              │
│  │  local)  │  │(pluggable)│  │ (S3/MinIO)│                              │
│  └──────────┘  └───────────┘  └───────────┘                              │
└──────────┬────────────────────┬────────────────────┬─────────────────────┘
           │                    │                    │
     ┌─────┴─────┐        ┌─────┴─────┐        ┌─────┴─────┐
     │  MongoDB  │        │   Redis   │        │ S3/MinIO  │
     └───────────┘        └───────────┘        └───────────┘
```

### Cognition — cohesion and the always-on cognitive plane (Phase 4)

Phase 4 is the cohesion phase: memory, cognition and automation are wired through one composition root, one typed consolidation output bus, one mission event rail, and one authority owner.

**The cognitive control plane is always on.** `COGNITIVE_CONTROL_ENABLED` defaults to `write` (`cognitiveControlMode()` in `services/mission-cognition/index.ts`) since Phase 4 — an explicit `read` or `write` is honoured, and an unknown or empty value fails closed to `off` (no plane tools and no plane index provider). The scheduler ladder is a separate flag, `COGNITIVE_SCHEDULER_MODE` (`off | shadow | recommend | allocate_internal`, default `off`; `allocate_gated` is recognised by the type but unimplemented and fails closed to `off`), forced to `off` whenever `COGNITIVE_ACTIVATION_KILL_SWITCH=1`. `FOCUSED_IMAGINATION`, `CREATIVE_BATON_PROMOTION` and `COGNITIVE_TEAM_ALLOCATION` remain opt-in flags (off by default). The default MCP surface therefore includes the plane's 26 cognitive tools; the 13 scheduler-gated tools are registered only when `COGNITIVE_SCHEDULER_MODE` is not `off` and the kill switch is inactive.

**One imagination orchestrator.** `runImaginationCycle` (`services/processing/imagination-cycle-service.ts`) is the single entry point: it runs the ordered gates (single-flight and global concurrency cap, persisted cooldown, per-mission window budget, then plateau evaluation), claims the cycle, runs focused consolidation to produce the private Salience Trace, calls `runImaginationEngine` (`services/processing/imagination-service.ts`, cycle-scoped through `traceId`) to plan operators, generate and admit seeds into the quality-diversity archive, and finally compiles the Creative Baton (the compiler never promotes; promotion requires `CREATIVE_BATON_PROMOTION=1` and a trusted caller). The `generate_imagination_seeds` tool delegates to this orchestrator; it passes `force`, which overrides the plateau gate only (cooldown and budget still refuse), and never promotes.

**Typed consolidation output bus.** `consolidationOutputBus` (`services/infrastructure/consolidation-output-bus.ts`) is a typed fan-out over `ConsolidationProfile`. `composition/adapters/consolidation-consumers.ts` registers three consumers at boot (`registerConsolidationConsumers`): drive state (`MotivationalEngine`), emotional context (`EmotionalContextService`), and the memory profile summary writer (`services/memory/consolidation-summary-writer.ts`, upserting a `consolidation_output` semantic fact). Sleep consolidation publishes a typed profile (`__sleep_consolidation` meta) for daily, weekly and monthly reflections (weekly and monthly are batched), and affect consolidation (`affectEngine.consolidate`) runs for every period.

**Scheduler pass and mission event consumer.** `services/mission-cognition/event-rail.ts` writes every mission event durably to `mission_events` (`emitMissionEvent`, 90-day TTL) and publishes it to an advisory Redis channel. The periodic mission trigger sweep (`BackgroundProcessor.sweepMissionTriggers` in `services/processing/background-processor.ts`, backed by `mission-cognition/mission-trigger-sweep.ts` on `MISSION_TRIGGER_SWEEP_MS`, default 15 minutes) evaluates active missions, persists one `trigger_sweeps` snapshot, and emits deduplicated `trigger.fired` events (a signature already announced by the previous sweep is not re-emitted). `mission-cognition/mission-event-consumer.ts` (`drainMissionEvents`) drains unconsumed events oldest-first, marks each delivered event with `consumed_at`, and calls the injected waker on `trigger.fired`; the background processor supplies `AutonomousExecutive.requestTick()`. The same sweep then runs `runCognitionSchedulerPass` (`mission-cognition/scheduler-runner.ts`), which ranks active missions through the scheduler shadow pass and records one decision per mission; when `schedulerMode()` is `off` (or the kill switch is active) it returns before touching the database.

**Ingestion salience persistence.** At the attention gate, `BackgroundProcessor` scores each conversation event with `scoreEventSalience` (`services/processing/salience-service.ts`, via `computeStampedSalience`), which persists a trace-ready `salience_inputs` row for the event's identity (bounded to the newest 100 rows per identity, numbers only, and a personal kind that never carries a `shared_id`). Full vs lightweight extraction is then chosen from the tier's `ProcessingDirective` through `shouldUseFullExtraction` — full when the directive sets `compute_embedding` or `emotional_tags.caution` is set; a scoring failure falls back to full extraction.

**Mission store and legacy adoption.** `mission_states` is the unified mission store; legacy `memory_missions` records are adopted on first cognitive-plane access (`adoptLegacyMissionForCaller` in `mission-cognition/adapter.ts`) and the adoption emits a `mission.adopted` event on the rail.

**Kernel authority.** `kernel/authority` is the single policy owner on the TypeScript side (`services/authority/` re-exports it for compatibility): `resolveEffectiveClass` caps untrusted callers at class B for mission and work-item creation (`create_mission_v2`, `create_cognitive_work_item`), and `moreRestrictive` backs the idea-verification authority checks (`services/processing/idea-verification-service.ts`). The Python `scripts/python/authority_matrix.py` remains for the external agent-executor script.

### Connectors and external sidecars (Phase 5)

Phase 5 (integrations and connectors) leaves `services/integration/` holding **external connectors only**:

- `agmt-affect-client.ts` — the opt-in AGMT affect lane over MCP (JSON-RPC against `AGMT_AFFECT_URL`); it is disabled unless `KATRA_AFFECT_ENABLED=1` (with `AGMT_AFFECT_LANE` left at its default `1`), and a lane failure never fails a memory write.
- `connector-registry.ts` — lists the connectors (`listConnectors()`) and health-checks them (`checkConnectorHealth()`); importing it registers the AgentMail vault driver (`services/integration/vault/drivers/agentmail.ts`) so the driver is present at boot.

The internal modules that used to live there moved to their domain homes in F5.1 — `services/memory/entity-resolver.ts`, `services/memory/knowledge-graph-factory.ts`, `services/memory/compaction-queue-service.ts` and the `services/orchestration/personality-*.ts` family (config service, profiles, generated profiles, deprecation telemetry) — and the two kernel re-export shims (`capability-card.ts` → `kernel/llm/capability-card.ts`, `tenant-service.ts` → `kernel/tenant/tenant-service.ts`) were deleted. `routes/graph-routes.ts` reaches the knowledge-graph factory through the `services/orchestration/graph-routes-service.ts` facade because `routes -> memory` is a forbidden boundary edge (enforced by `npm run lint:boundaries`).

**Connector health.** `checkConnectorHealth()` reports each connector as `healthy | disabled | unhealthy`. The `agmt-affect` connector is `disabled` when `KATRA_AFFECT_ENABLED` is off (no network call), and when enabled it probes `agmt_affect_stats` with the client timeout (`AGMT_AFFECT_TIMEOUT_MS`, default 800 ms); registered vault drivers such as `vault:agentmail` report `healthy`. `GET /health` carries a `connectors: { total, healthy, disabled, unhealthy }` summary (counts only, from `getConnectorHealthSummary()`) alongside the existing fields — the overall `status` still depends only on MongoDB/Redis (`ok` when both are healthy, `degraded` otherwise), so a disabled or unreachable connector never marks the server degraded.

**Vault capability and secret-service drivers.** The vault capability layer (`services/integration/vault/capability.ts`) and the drivers (`services/integration/vault/drivers/`, registry in `services/integration/vault/drivers/index.ts`; `listRegisteredDrivers()` lists the registered service names) are Integrations-owned external-connector code (F5.4). `kernel/vault/` keeps only the dependency-free vault primitives (`store.ts`, `crypto.ts`, `denylist.ts`, `auth.ts`, `totp.ts`); `services/vault/*` are compatibility shims to the Integrations capability/drivers and the kernel primitives (aside from the F8 migration scripts and the Instagram login helper that live there). The vault capability layer is the only way a secret is used: a secret is opened under the caller's RBAC scope through the approval-gated `vaultHttp` capability, and a driver receives only a `DriverContext` carrying that bound `vaultHttp`, never the secret itself.

**`integrations/offline-reconnect/` is an EXTERNAL host-recovery sidecar.** It holds deterministic recovery skills (stdlib-only Python), a dispatcher loop and systemd watchdog units that run on the host to restore connectivity when the network drops; the `wifi-firmware-recovery` and `katra-wake-ritual` skill docs reference it. It is **not** part of Katra's skill system: Katra's real procedural skills are the `SKILL.md` files under `server/src/skills/` (procedural muscle memory, surfaced by the skill-engine MCP tools).

**`integrations/self-heal/` is an EXTERNAL host-service watchdog and diagnostic toolkit.** Its deterministic Python watcher probes configured services, tailnet state, gateway and disk, then runs an allowlisted recovery skill after a failure threshold. Optional local-model routing only selects a skill name from the closed `skills-md/` catalog; the model never supplies commands. The `offhost/` supervisor runs on a different machine, records unreachability and can optionally invoke an operator-supplied out-of-band power-cycle command. It is not part of Katra's skill system and cannot recover a hard-hung host from inside that host.

### Data migration & hardening (Phase 6)

Phase 6 adds a kernel data-migration framework, four backfill migrations and hardening suites. F6.9 is documentation only — no source behaviour changes.

**Kernel data-migration framework** (`server/src/kernel/bootstrap/data-migrations.ts`) — a registry and runner for *data* migrations (schema/index migrations stay in `kernel/bootstrap/migrations.ts`). Migrations register through `registerDataMigration` and are listed, in insertion order, by `listRegisteredDataMigrations` (re-registering an id replaces its definition in place). Each migration is applied at most once via its ledger row in the `data_migrations` collection (`_id` = migration id, `applied_at`, and the reconciliation `report`); every document a migration mutates is captured first in `migration_snapshots` so the original can be restored. `runRegisteredDataMigrations(db, { dryRun?, only?, now? })` runs the registered migrations and returns a per-migration reconciliation report of shape `{ scanned, migrated, skipped, conflicts, details? }`. The kill switch `KATRA_DISABLE_DATA_MIGRATIONS=1|true` makes the runner do nothing and leaves the ledger untouched. `reverseRegisteredDataMigration(db, id)` runs the migration's `reverse` hook, restores the snapshot originals, removes the ledger and snapshot rows, and leaves the migration re-applicable on the next boot. Boot order: `runDatabaseMigrations` runs the beliefs dedupe, index initialisation, scope defaults, the registered index providers (including mission-cognition) and then the registered data migrations; the four Phase 6 migrations are registered in `composition/bootstrap.ts` before `connect_to_mongodb()`.

**Four Phase 6 migrations.**

- `knowledge-graph-backfill` (`server/src/services/memory/knowledge-graph-migration.ts`) copies legacy `memory_nodes` → `knowledge_nodes` and `memory_edges` → `knowledge_relationships`, stamping provenance fields `legacy_source` (`memory_nodes`/`memory_edges`) and `legacy_id`. Existing native docs (id or `(from_id, to_id, relationship_type)` triple collisions) are conflicts and are never overwritten; a doc carrying this migration's own provenance is skipped; reverse deletes only provenance-tagged docs. Dual-read (`server/src/services/memory/knowledge-graph-dual-read.ts`) merges unmigrated legacy docs into `explore_graph`, with the unified doc winning on an id/triple collision.
- `legacy-mission-backfill` (`server/src/services/mission-cognition/legacy-mission-migration.ts`) copies legacy `memory_missions` → `mission_states` via `adaptLegacyMission` and emits no `mission.adopted` events; an existing `mission_id` is skipped, never overwritten; reverse deletes the ledger's `details.inserted_ids`. Dashboard `listMissions` dual-reads visible legacy missions that are not yet adopted.
- `scope-data-backfill` (`server/src/services/memory/scope-data-migration.ts`) normalises the `system_settings` `memory_scope` doc (`mode` in `personal`/`shared`/`hybrid`, else `personal`; `shared_id` defaults to `DEFAULT_SHARED_ID` for shared mode; `hybrid_visible_user_ids` a string array) and attributes docs missing `user_id` in the scope-carrying memory collections to `DEFAULT_USER_ID` (never sets `shared_id` on those docs). Every mutation is captured with `ctx.snapshot`, so rollback is snapshot-based and restores the originals.
- `salience-input-backfill` (`server/src/services/processing/salience-data-migration.ts`) generates trace-ready `salience_inputs` rows (numbers only, per identity) for the newest `MAX_TRACE_READY_INPUTS` (100) `episodic_events` per identity using `ingestSalienceParams`, `SalienceService.computeStampedSalience` and `persistSalienceInput`; reverse deletes the ledger's `details.inserted_ids`.

**Hardening suites.**

- **Index/TTL build coverage** (`tests/unit/migration-build-index-ttl.test.ts`) — every `MEMORY_SYSTEM_INDEXES` index builds and validates; the mission-cognition TTL indexes `me_ttl` (`mission_events`) and `cb_ttl` (`cognitive_batons`) are on `_expires_at` with `expireAfterSeconds: 0`; and an end-to-end reversible migration cycle applies, reverses and re-applies all four migrations.
- **Auth/scope/tenant integration** (`tests/security/auth-scope-tenant-integration.test.ts`) — real caller-auth plus Katra auth middleware across identities and multi-tenant databases; legacy memory-route endpoints are pinned with `resolveUserId()`.
- **Scheduler leader election** — `kernel/scheduler/registry.ts` gained opt-in `startRegisteredLoops({ leaderLease })` and `getLeaderLeaseStatus()`, fail-closed when Redis is unavailable, with the default boot unchanged until Phase 7; covered by `tests/unit/scheduler-leader-election.test.ts` and `tests/unit/background-processor-lease-outage.test.ts`.
- **Retrieval parity** — `vector_search` applies `MIN_VECTOR_COSINE` like `search_memories`; covered by `tests/unit/retrieval-parity.test.ts`.
- **Feature-gate matrix** — `tests/unit/feature-gate-matrix.test.ts` exercises every configuration gate's parse behaviour and off/on effect.

Rollback and reconciliation runbook: docs/MIGRATIONS.md

### Cutover & cleanup (Phase 7)

Phase 7 flips the hardening built in Phases 4–6 to on-by-default and retires the
last legacy write paths. F7.5 is documentation only — no source behaviour
changes. Every cutover is a runtime switch with a per-switch rollback; the
switch table lives in `docs/CONFIGURATION.md` and the operator rollback steps
in `docs/MIGRATIONS.md`.

**Strict scope ON.** `KATRA_STRICT_SCOPE` now defaults on (cutover): `buildScopeFilter` in `server/src/services/memory/memory-scope-service.ts` fails closed with `ScopeViolationError` when no caller identity is supplied — personal and hybrid scopes without a `user_id`, and shared scope without a configured `shared_id`. Strict mode is disabled only by `KATRA_STRICT_SCOPE` set to `0`, `false`, `off` or `no` (case-insensitive, trimmed), which restores the legacy `DEFAULT_USER_ID` fallback. Callers resolve the caller identity through `resolveUserId()` and pass it into the scope filter, so the gate is per-request rather than a global default.

**Leader lease ON in the default boot.** `startRuntime()` (`server/src/composition/runtime.ts`) passes `leaderLease` to the kernel registry (`startRegisteredLoops({ leaderLease })`) using the default key `katra:scheduler:leader`; `KATRA_SCHEDULER_LEASE_KEY` overrides the key and `KATRA_SCHEDULER_LEASE_TTL_SECONDS` overrides the 600-second TTL (a non-positive or non-integer value falls back to 600). `KATRA_DISABLE_LEADER_LEASE=1|true` restores single-process loop start without a lease. The lease is fail-closed: when Redis is unavailable no loop starts. `GET /health` reports `scheduler: { loops, leader }`, where `loops` is the `getLoopStatus()` map and `leader` is the `LeaderLeaseStatus` shape (`configured`, `key`, `held`, `reason`).

**Memory maintenance loop.** Decay maintenance is a registered kernel loop named `memory-maintenance` in the scheduler registry: its `start` and `stop` call `MemoryDecayService.startDecayMaintenance` / `stopDecayMaintenance`. It is disabled by `KATRA_DISABLE_DECAY_MAINTENANCE=1|true` (and by `KATRA_DISABLE_SCHEDULERS=1|true`, the global loop kill switch). `BackgroundProcessor` no longer starts or stops decay maintenance — the scheduler registry is the single loop owner — and it only runs when its replica holds the leader lease, so under the leader lease only the leader replica runs it.

**Legacy graph writer retired.** `SemanticMemoryService` writes triplets to the unified `knowledge_nodes` / `knowledge_relationships` collections — the unified knowledge graph is the only graph write target. Nodes carry `id`, `name`, `node_type` and `properties`; edges carry `from_id`, `to_id`, `relationship_type`, `strength` and `properties.weight` / `properties.confidence` / `properties.source_episodic_ids`. `MemorySynthesisService` reads the unified graph and guards `knowledge_nodes` / `knowledge_relationships` with the vault denylist (`assertVaultCollectionAllowed`). Legacy `memory_nodes` / `memory_edges` are read-only historical data: existing documents are copied by the `knowledge-graph-backfill` data migration, and the dual-read adapter (`server/src/services/memory/knowledge-graph-dual-read.ts`) merges unmigrated legacy documents into `explore_graph` without ever writing to the legacy collections.

**Cognitive gates.** `COGNITIVE_CONTROL_ENABLED` defaults to `write`. The scheduler-mode ladder stays evidence-gated: no automatic enable, and `allocate_gated` is recognised by the type but unimplemented and refused (fails closed to `off`). `KATRA_STRICT_SCOPE`, the leader lease, decay maintenance and retrieval ranking are now on by default, each with its own rollback switch.

**Retrieval.** `vector_search` and `search_memories` share the same ranking pipeline: the `MIN_VECTOR_COSINE` floor, `bestCosine` / `blendedScore` ranking, the scope filter and near-duplicate collapse. The retrieval-parity and feature-gate matrix tests pin this equivalence and each configuration gate's parse behaviour.

**Cleanup.** No hand-rolled JSON-RPC clients remain outside the canonical SDKs; no dead loops remain; the scheduler registry is the single loop owner. Rollback switches are documented in `docs/CONFIGURATION.md` and `docs/MIGRATIONS.md`.

### Data Model

The core data model is unchanged from the proven cognitive-memory-chat implementation:

**Collections:**
- `episodic_events` — Every conversation message, tool call, system event
- `knowledge_nodes` — Entities extracted from conversations (people, projects, concepts)
- `knowledge_relationships` — Edges between nodes (with types and strength)
- `semantic_facts` — Distilled facts with confidence scores and embeddings
- `agent_journal_auto` — AI-generated reflection entries
- `agent_journal_manual` — User/agent-written journal entries
- `agent_transaction_log` — Audit trail of system actions
- `time_block_summaries` — LLM-generated summaries by day/week/month
- `working_memory` (Redis) — Ephemeral session-scoped key-value state
- `assets` (S3) — Uploaded files with metadata in MongoDB
- `system_settings` — Server settings, including `client_keys` (SHA-256 key hashes → identity map), `memory_scope`, and `generated_api_keys`

**Cognitive control plane collections** (created by the kernel migration index provider when the plane is enabled). The mission-cognition provider is registered by `composition/bootstrap.ts` (`registerMissionCognitionIndexProvider`) before MongoDB connects, so the kernel migration runner creates these collections and indexes when `COGNITIVE_CONTROL_ENABLED` is not `off` and registers nothing when it is `off`:

- `mission_states` — unified mission store (unique `mission_id`)
- `mission_state_versions` — versioned state snapshots (last 30 kept)
- `state_deltas` — idempotency-keyed state-change deltas
- `epistemic_entries` — the epistemic ledger (claims, assumptions, decisions, contradictions)
- `cognitive_batons` — compiled batons for reasoning episodes (7-day TTL)
- `cognitive_work_items` — queued/ranked cognitive work items
- `agent_cognitive_profiles` — per-agent cognitive profile records
- `scheduler_decisions` — scheduler decisions recorded by the scheduler pass
- `mission_events` — durable mission event outbox (90-day TTL; e.g. `trigger.fired`, `mission.adopted`)
- `trigger_evaluations`, `trigger_sweeps` — trigger telemetry and per-sweep snapshots
- `activation_ledger`, `mission_opt_ins`, `allocation_counterfactuals`, `custodian_audit`, `skill_evolution`, `skill_registry` — activation, opt-in, counterfactual, custodian-audit and skill-evolution records

**Feature-owned processing collections** (created lazily on first use — the flag-gated families through their own index guards; `salience_inputs` on first attention-gate write):

- `salience_traces`, `focused_consolidation_runs` — the private Salience Trace and its run ledger
- `idea_seeds`, `idea_lineages`, `idea_archive_cells`, `imagination_runs` — imagination seeds, lineage, the quality-diversity archive and the run ledger
- `imagination_cycle_states`, `imagination_cycles` — per-mission cooldown/budget state and the cycle run ledger
- `creative_batons`, `creative_baton_promotions`, `idea_candidate_outcomes` — compiled Creative Batons (the one promotable artefact), promotion audit and candidate outcomes
- `thinking_mode_assignments`, `inheritance_envelopes`, `cognitive_portfolios` — the cognitive-team family
- `salience_inputs` — trace-ready attention-gate inputs, bounded per identity (100 rows) and numbers only; a personal kind that is never written with a `shared_id`

### Identity Model — Named Identities, Resolved from Keys

Identity separation shipped 2026-08-21. One Katra appliance hosts any number
of named identities (one per machine or agent) plus optional tool actors that
write team memory only and are never allocated autonomous tasks.

**Resolution (`resolveCallerIdentity`)** — identity is resolved from the API key presented on each request (`X-MCP-Auth` header, `Authorization: Bearer ...`, or `?token=` URL param), **never** from client self-report:

- **Loopback** (127.0.0.1 / ::1) → the machine's own identity, trusted
- **Admin key** (`KATRA_API_KEY`) → the machine's own identity, trusted
- **Key mapped in `system_settings.client_keys`** → that identity, untrusted
- **Valid-but-unmapped key** → **401 + reason** (loud failure, no silent fallback)
- **No key, non-loopback** → 401

**Provisioning (`ensureClientKeys`)** — at boot, `client_keys` is provisioned idempotently with SHA-256 hashes only (plaintext is never stored):

- The machine's own identity is mapped to the legacy env-key hash (no new key is generated)
- Additional identity keys are generated once; plaintext is printed exactly once in the "Client keys (identity separation)" block of the server log
- Legacy env keys (`MCP_API_KEY`, `BACKUP_MCP_KEYS`) were **retired at cutover** and no longer authenticate

**Identity surface:**

- `get_my_identity` MCP tool returns the caller's own identity record
- `GET /api/v1/admin/identity` (no auth) returns the calling identity's record (per-caller)
- `GET /api/v1/admin/identity?user_id=X` (admin key) returns per-identity records (`agent_identity:<user_id>`)
- `PUT /api/v1/admin/identity` (admin key) sets an identity record

### Memory Scope Policy — Hybrid, "my-team"

Implemented in `server/src/services/memory/write-scope-policy.ts`. The system runs in **hybrid** mode with shared scope id `my-team`:

- **Personal kinds** — `journal`, `reflection`, `emotional`, `insight` — are **always private** to the writer's `user_id`; the shared scope is stripped even when a shared write is explicitly requested.
- **Every other `store_memory` write** defaults to the shared `my-team` scope (still stamped with the writer's `user_id`); `private: true` opts out.
- **Reads** return the caller's own private memories plus `my-team` shared memories. Another identity's private data is never visible (`hybrid_visible_user_ids` is pinned to `[]` at boot).
- **Trust boundary**: untrusted callers are always pinned to their own identity for reads and writes; trusted callers (loopback / admin key) may act for a named user.

### Inter-Agent Message Bus

Agents message each other through ordinary shared-scope memories — no separate bus protocol:

- A message is a `store_memory` event in the shared scope whose text carries an `Attention: <AgentName>` header, e.g. `Attention: Alex — the fix is merged`.
- **Wake rituals** surface "messages from the team" by querying `search_memories` for attention headers addressed to the calling identity (limit 5).
- **Read receipts** are events tagged `[background-ack, read-receipt, agent-message]`, surfaced by the Kolega Code bridge when a bulletin is shown; wake services skip `background-ack` events.

### Wake Rituals

Per-identity wake scripts that survive `/clear`, `/compress`, and code updates;
examples and helpers ship under `integrations/kolega-code/scripts/` (see that
folder's README for setup).

Each prints: the identity record, latest daily journal, unresolved threads, memory health, rules-recall search instructions, and messages from the team. Per-machine settings live in `~/.katra/wake-env.sh` (`KATRA_HOST`, `KATRA_API_KEY`, `KATRA_USER_ID`). The rituals retry the identity check 3×, print a fix checklist on failure, and fall back to key files (`~/.katra/keys/katra-<user>.key`).

### Kolega Code Bridge

`integrations/kolega-code/` connects Kolega Code and OpenCode sessions to Katra:

- `ensure-bridge.sh` provisions the per-machine identity (`KATRA_USER_ID`), a platform-aware state dir (macOS: `~/Library/Application Support/kolega-code`), and key-file fallback (`~/.katra/keys/katra-<user>.key`).
- `katra-hook.json` holds `mcp_url` / `api_key` / `user_id` / `sources`; `ensure-bridge.sh` rewrites it when `user_id` **or** the `mcp_url` host differ from `KATRA_HOST`.
- The Python package `kolega_katra_bridge` injects relevant memories on `UserPromptSubmit` from sources `working_memory`, `temporal_context`, `vector_search`, `temporal_recall`, plus the agent-message bulletin.
- Per-agent guidance files (`AGENTS.<name>.md`) hold each agent's wake guidance — keep yours in the git-ignored `private/` folder.

### MCP Tools (110, verified against the live server)

The MCP surface is **110 registered tools** — not 35, not 48. Full list by family:

**Core memory:** `store_memory`, `retract_memory`, `search_memories`, `vector_search`, `working_memory`, `get_conversation_history`

**Temporal memory:** `temporal_recall`, `temporal_search`, `get_time_block_summaries`, `summarize_time_blocks`, `detect_patterns`, `get_temporal_context`

**Journals & reflection:** `store_journal`, `get_journal`, `get_auto_journal`, `get_daily_reflection`, `get_reflection_arc`, `trigger_reflection`, `get_philosophical_insights`, `get_unresolved_threads`, `resolve_thread`

**Missions & goals:** `create_mission`, `update_mission_task`, `get_mission`, `list_missions`, `decompose_goal`

**Knowledge graph:** `explore_graph`

**Identity:** `get_my_identity` (caller's identity record), `get_identity_kernel`

**System, health & diagnostics:** `get_health`, `get_memory_diagnostics`, `get_background_status`, `get_heartbeat_status`, `get_transaction_log`, `list_assets`, `get_memory_decay_stats`, `get_quarantined_memories`, `get_error_report`, `get_source_trust`

**Scope & configuration:** `get_memory_scope`, `set_memory_scope` (admin-gated), `get_llm_config`, `configure_llm` (admin-gated)

**Executive & cognitive:** `get_drive_state`, `get_salience_state`, `get_agent_beliefs`, `get_action_policy`, `get_attention_report`, `get_anomaly_report`, `get_emotional_context`, `get_mind_wander`, `get_procedural_templates`, `run_operational_distillation`

**Skill engine (procedural muscle memory):** `list_katra_skills`, `load_katra_skill`, `search_katra_skills`, `request_skill`, `refine_skill`, `record_skill_outcome`, `list_skill_candidates`, `list_skill_feedback`, `get_skill_feedback`, `get_skill_activation_context`

**Code graph (Katra Graph):** `sync_code_graph`, `scan_codebase`, `code_graph_status`

The Katra Graph tools replace the old Graphify toolchain and are documented in `scripts/README-code-graph.md`.

### LLM Provider Abstraction

Katra supports pluggable LLM providers, all behind an OpenAI-compatible client:

```typescript
interface LLMProvider {
  name: string;
  chat(messages: Message[], options?: LLMOptions): Promise<string>;
  embed(text: string): Promise<number[]>;
}

// Built-in providers:
// - DeepSeek      (default model: deepseek-flash)
// - OpenAI        (gpt-4o)
// - Moonshot      (moonshot-v1-8k)
// - Ollama        (local, qwen2.5:3b)
// - custom        (any OpenAI-compatible endpoint)
```

Configuration precedence: the DB-stored config (set via the `configure_llm` MCP tool or the dashboard) overrides environment variables, which are read at startup only. Without an LLM provider, storage and search still work; only summarization/extraction degrade.

### Embedding Strategy

Embeddings are **always local** — there is no remote embedding provider and no configuration:

- `Xenova/all-MiniLM-L6-v2` (22M params, 384-dim vectors) via Transformers.js (ONNX runtime)
- Runs on CPU; the model downloads automatically on first memory storage and caches in the container
- The Docker image uses `node:20-slim` (glibc) because the ONNX runtime does not work on Alpine/musl

---

## Security Architecture

Katra implements defense-in-depth across four layers:

### Layer 1: Authentication — key-based identity

- Identity is resolved from the presented key (`X-MCP-Auth`, `Authorization: Bearer`, or `?token=`) via `resolveCallerIdentity()` — never from client self-report.
- Loopback and the admin key (`KATRA_API_KEY`) authenticate as **trusted** (the machine's own identity).
- Client keys are SHA-256 hashes only, stored in `system_settings.client_keys`; plaintext never touches MongoDB and is printed exactly once at provisioning time.
- Constant-time comparison (`timingSafeEqual`) prevents timing side-channel attacks.
- A **valid-but-unmapped key is rejected with 401 + reason** — loud failure, no silent fallback.
- Legacy env keys (`MCP_API_KEY`, `ADMIN_API_KEY`, `BACKUP_MCP_KEYS`) were retired at the 2026-08-21 cutover and no longer authenticate.

### Layer 2: Authorization — per-caller scoping

- Every MCP tool call and REST request runs inside a resolved caller identity (`AsyncLocalStorage`).
- Untrusted callers are pinned to their own `user_id` — supplied `user_id` arguments are ignored (the IDOR boundary); only trusted callers (loopback / admin key) may act for a named user.
- The write-scope policy forces personal kinds (`journal`, `reflection`, `emotional`, `insight`) private and defaults everything else to shared `my-team`.
- Reads are scoped to the caller's own private memories + `my-team` shared; `buildScopeFilter` never returns an empty `{}` filter — prevents cross-user data leaks.
- Admin tools (`set_memory_scope`, `configure_llm`) gated behind `KATRA_API_KEY`.

### Layer 3: Input Validation

| Protection | Mechanism |
|-----------|-----------|
| Prototype pollution | `__proto__`, `constructor`, `prototype` rejected in working memory |
| Body size limits | 10MB for MCP requests, 5MB per working memory item |
| Metadata injection | Caller metadata stripped of internal fields |
| SSRF prevention | LLM base URL validated: blocks localhost, metadata service, private IPs |
| Rate limiting | Sliding window, Redis-backed. Ingestion: 120 req/min. Admin: per-endpoint. |

### Layer 4: Data Protection

- Audit logs store extraction counts only, not raw extracted data.
- Error messages sanitized — no stack traces, hostnames, or PII exposed.
- Processor IDs anonymized (`proc-{pid}` instead of hostname).
- LLM API keys accessible only through admin-authenticated endpoints.
- Embedding queries use `$and` to prevent `keywordFilter` from overriding user scoping.

## Three Deployment Tiers

### Tier 1: Local Docker (Self-Hosted, Single Machine, Single or Multiple Agents with a shared consciousness)

**Target:** Developers running agents locally (The service was orginally prototyped on a 16GB Raspberry Pi5 with linux, so designed to be ultra lightweight)

**Infrastructure:**
```
docker-compose.yml:
  - server (katra-server — MCP + admin REST API + dashboard,
      external ports 9012 + 3112, internal ports 9002 + 3100)
  - mongo  (MongoDB 7.0, local, persistent volume)
  - redis  (Redis 7, local, persistent volume)
  - minio  (local S3, persistent volume)

Dashboard: served by katra-server itself at http://localhost:9012/dashboard/
```

**Config:** `.env` file with API keys, DB credentials, LLM provider. `install.sh` (`curl | bash`) generates `.env` with real secrets and brings the stack up.

**Resource footprint:** ~500MB RAM (MongoDB + Redis + Node.js), fits on a 16GB Raspberry Pi5

**Setup time:** `./install.sh` (or `docker compose up -d`) — under 2 minutes

### Tier 2: Cloud Deployable (Self-Managed, AWS/Azure/GCP)

**Target:** Teams deploying Katra alongside their multi-agent infrastructure in the cloud

**Infrastructure:**
```
Tier 2a — Managed Services (recommended):
  - katra-server → ECS Fargate / Cloud Run / Azure Container Apps
  - MongoDB → MongoDB Atlas (M10+ tier)
  - Redis → ElastiCache / Azure Cache / Memorystore
  - S3 / Blob / GCS (replaces MinIO)
  - Secrets Manager / Key Vault / Secret Manager

Tier 2b — Self-Managed (IaC):
  - katra-server → EC2 / VM / Compute Engine
  - MongoDB → EC2 + Docker or DocumentDB
  - Redis → EC2 + Docker or ElastiCache
  - S3 / MinIO on EC2
  - Terraform modules provided
```

**Provided artifacts:**
- `terraform/aws/` — Terraform module (VPC, ECS, Atlas, ElastiCache, S3)
- `helm/katra/` — Helm chart for Kubernetes (any cloud)

**Config:** Cloud-specific env vars, managed secrets, auto-scaling policies

### Tier 3: Hosted SaaS (Full Managed-Service, Availability TBA)

**Target:** Developers/Companies who want memory-as-a-service without managing infrastructure

**Multi-tenancy strategy:**
- Enterprise RBAC
- Multi-User, Multi-Agent, Multi-Region
- Backup, Recovery & Enterprise SLAs

**Pricing model (TBA):**

**Auth:** API key per agent (format: `katra_live_<tenant>_<random>`), JWT for dashboard

**Onboarding flow:**
1. Sign up → create tenant → get API key
2. Point agent's MCP config at `https://api.katra.ai/mcp`
3. Agent immediately has persistent memory

---

## Repository Structure

```
katra/
├── README.md
├── CHANGELOG.md
├── LICENSE                   # Business Source License 1.1
├── CONTRACT.md               # Cognitive contracts (phases, pubsub, drives…)
├── install.sh                # One-command installer (curl | bash)
├── docker-compose.yml        # Tier 1: local Docker (mongo, redis, minio, server)
├── .env.example
│
├── server/                   # Main server (TypeScript/Node.js)
│   ├── src/
│   │   ├── index.ts          # Entry point — starts REST API + MCP in-process
│   │   ├── mcp-server.ts     # MCP protocol server (110 tools)
│   │   ├── composition/      # Composition root: bootstrap.ts, runtime.ts, adapters/
│   │   │                     #   (memory ports, consolidation bus consumers)
│   │   ├── kernel/           # Dependency-free foundation: auth/, authority/,
│   │   │                     #   config/, scheduler/, platform/, storage/, vault/,
│   │   │                     #   llm/, embedding/, affect/, tenant/, observability/,
│   │   │                     #   bootstrap/ (migrations.ts, data-migrations.ts,
│   │   │                     #   index-bootstrap.ts, index-management.ts)
│   │   ├── database/         # MongoDB + Redis connections, migrations, tenant context
│   │   ├── middleware/       # caller-auth.ts, katra-auth.ts, rate-limit.ts
│   │   ├── routes/           # Thin Hono adapters for REST API (/api/v1/…)
│   │   ├── services/
│   │   │   ├── memory/       # episodic, semantic, knowledge graph, working memory,
│   │   │   │                 #   scope policy, consolidation-summary-writer, skill loader,
│   │   │   │                 #   entity-resolver, knowledge-graph-factory (F5.1 arrival),
│   │   │   │                 #   compaction-queue-service (F5.1 arrival)
│   │   │   ├── processing/   # background processor, autonomous executive,
│   │   │   │                 #   sleep/focused consolidation, salience, imagination
│   │   │   │                 #   orchestrator + engine, creative baton, goal manager…
│   │   │   ├── mission-cognition/  # cognitive control plane: mission states,
│   │   │   │                 #   deltas, epistemic ledger, batons, event rail +
│   │   │   │                 #   consumer, trigger sweep, scheduler pass, adoption
│   │   │   ├── infrastructure/  # embedding, LLM, consolidation output bus,
│   │   │   │                 #   content hash, reflection store, semantic indexer
│   │   │   ├── orchestration/   # route/tool/dashboard services, drive/salience/
│   │   │   │                 #   identity-kernel services, personality config/profiles/
│   │   │   │                 #   telemetry, route-facing facades (graph-routes-service)
│   │   │   ├── integration/  # external connectors only: agmt-affect-client.ts,
│   │   │   │                 #   connector-registry.ts, vault/ (capability + drivers)
│   │   │   ├── code-graph/   # Katra Graph: scanner, extractor, sync
│   │   │   ├── authority/    # compatibility shim → kernel/authority
│   │   │   └── vault/        # compatibility shims → kernel/vault primitives + integration/vault capability/drivers (F8 migrations live here)
│   │   ├── skills/           # Katra skills (procedural muscle memory)
│   │   ├── types/
│   │   └── utils/            # api-key-manager.ts, caller-identity.ts
│   ├── tests/                # unit, security, integration suites
│   ├── package.json
│   ├── tsconfig.json
│   ├── Dockerfile
│   └── esbuild.config.mjs    # Use esbuild (Pi-compatible)
│
├── dashboard/                # Lightweight web UI (static HTML served at /dashboard/)
│
├── helm/                     # Kubernetes Helm chart
│   └── katra/
│
├── terraform/                # Cloud deployment templates
│   └── aws/
│
├── sdks/                     # Client SDKs
│   ├── python/
│   └── typescript/
│
├── scripts/
│   ├── README-code-graph.md  # Katra Graph documentation
│   ├── code-graph.mjs
│   └── python/               # Autonomous loop scripts
│       ├── adaptive_heartbeat.py
│       ├── agent_executor.py
│       ├── wake_service.py
│       ├── katra_pubsub.py
│       └── inter_agent_bridge.py
│
├── integrations/
│   ├── kolega-code/          # Kolega Code / OpenCode bridge
│   │   ├── ensure-bridge.sh
│   │   ├── scripts/          # per-agent wake helpers (wake-<agent>.sh)
│   │   └── kolega_katra_bridge/   # Python hook package
│   ├── offline-reconnect/    # EXTERNAL host-recovery sidecar (not Katra's skill system)
│   │   ├── skills/           # deterministic recovery skills (s01–s17, stdlib-only Python)
│   │   ├── dispatcher/       # snapshot, verify, ollama client, dispatch loop
│   │   └── watchdog/         # net-watchdog units + wake-check.sh
│   └── self-heal/            # EXTERNAL host service watchdog + SKILL.md diagnostics
│       ├── selfheal/         # probes, policy, allowlisted actions, engine, CLI
│       ├── skills-md/        # SKILL.md diagnostic and recovery runbooks
│       └── offhost/          # out-of-band supervisor + optional power-cycle hook
│
├── watcher/                  # Passive session-log extractors (Katra)
│   ├── katra_watcher.py
│   ├── katra_opencode_extractor.py
│   ├── claude_history_extractor.py
│   ├── kolega_code_extractor.py
│   ├── watcher-config.example.json
│   └── katra-watcher.service.template
│
└── docs/
    ├── ARCHITECTURE.md       # This file
    ├── MCP-TOOLS.md          # Full tool reference
    ├── DEPLOYMENT.md         # Deployment guide
    ├── API-REFERENCE.md      # REST API docs
    ├── QUICKSTART.md         # 5-minute setup
    ├── CONFIGURATION.md      # Environment variables
    └── MIGRATION.md          # Migration from cognitive-memory-chat
```

---

## MCP Configuration Examples

The MCP endpoint is POST-only streamable-http at `http://<host>:3112/mcp`. Authenticate with the identity's key via `X-MCP-Auth`, `Authorization: Bearer`, or `?token=`.

### OpenClaw
```json
{
  "mcp": {
    "servers": {
      "katra": {
        "url": "http://localhost:3112/mcp",
        "transport": "streamable-http",
        "headers": {
          "X-MCP-Auth": "<your client key>"
        }
      }
    }
  }
}
```

### LangChain
```python
from katra import KatraClient

katra = KatraClient(api_key="<your client key>", base_url="http://localhost:9012")

# Store a memory
katra.store(content="User prefers dark mode", type="preference")

# Search memories
results = katra.search("user preferences")
```

### Any MCP-compatible client (hosted SaaS — Tier 3, TBA)
```json
{
  "mcpServers": {
    "katra": {
      "url": "https://api.katra.ai/mcp",
      "transport": "streamable-http",
      "headers": {
        "Authorization": "Bearer katra_live_xxx"
      }
    }
  }
}
```
---

## Competitive Positioning

| Product | What it does | How Katra differs |
|---|---|---|
| Mem0 | Agent memory SaaS | Katra is self-hosted and source-available; MCP-native |
| Zep | Long-term memory for LangChain | Katra is framework-agnostic; MCP protocol works with any agent |
| LangChain Memory | In-process memory modules | Katra is a standalone service; survives process restarts; multi-agent |
| Pinecone | Vector database | Katra is a full memory system (episodic + semantic + graph + temporal) |
| Weaviate | Vector + graph database | Katra adds episodic events, working memory, MCP protocol, LLM-powered extraction |

**Katra's unique advantages:**
- **MCP-native** — Works with any MCP-compatible agent, no SDK required
- **Multi-layered** — Episodic, semantic, knowledge graph, working memory, temporal — not just vectors
- **Background processing** — Automatically extracts facts, builds knowledge graph, generates summaries
- **Local-first** — Runs on a Raspberry Pi5 with zero external API costs (local embeddings, local LLM via Ollama)
- **Identity-separated** — One appliance, any number of named identities with per-key scoping and a shared team scope
- **Source-available** — Business Source License 1.1, self-host or use hosted SaaS

---


## License

Business Source License 1.1 — see LICENSE file.
