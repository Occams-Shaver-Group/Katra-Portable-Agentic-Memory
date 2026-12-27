/**
 * Katra MCP Server — v3.0 (Katra Cognitive Memory)
 *
 * A remote cognitive memory layer for agentic LLMs.
 *
 * External agents (any MCP-compatible client)
 * connect to store, retrieve, and augment their memory. This server
 * does NOT provide reasoning, execution, or chat — it provides
 * memory primitives: store, recall, search, summarize, pattern-detect.
 *
 * Usage:
 *   node build/mcp-server.js                     # HTTP/SSE on port 3100
 *   node build/mcp-server.js --port 3100         # Custom port
 *   node build/mcp-server.js --host 0.0.0.0     # All interfaces
 *   node build/mcp-server.js --stdio             # stdio (Claude Desktop)
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, isAbsolute, relative, resolve as resolvePath, sep } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  type TextContent,
} from '@modelcontextprotocol/sdk/types.js';
import dotenv from 'dotenv';
import { z } from 'zod';
import { zodToJsonSchema } from './utils/zod-json-schema.js';
import { get_database, is_database_connected } from './database/connection.js';
import { getAgentIdentityName } from './services/infrastructure/agent-identity.js';
import { is_redis_healthy } from './database/redis-connection.js';
import { bootstrapKernel } from './composition/bootstrap.js';
import { working_memory_service } from './services/memory/working-memory-service.js';
import {
  searchMemories,
  vectorSearch,
  buildSemanticVectorFilter,
  buildScopedTextQueries,
  SearchMemoriesInput,
  VectorSearchInput,
} from './services/memory/memory-search-service.js';
import {
  getMemoryDiagnostics,
  getUnresolvedThreads,
  getDailyReflection,
  getAnomalyReport,
  getErrorReport,
  GetMemoryDiagnosticsInput,
} from './services/orchestration/read-tools-service.js';
import {
  StoreMemoryInput,
  RetractMemoryInput,
  handleStoreMemory,
  handleRetractMemory,
} from './services/orchestration/mcp-memory-write-service.js';
import {
  handleGetMemoryDecayStats,
  handleGetQuarantinedMemories,
  handleGetSalienceState,
  handleGetAttentionReport,
  handleGetDriveState,
  handleGetSourceTrust,
  handleGetActionPolicy,
  handleGetIdentityKernel,
} from './services/orchestration/mcp-state-tools-service.js';
import {
  handleGetEmotionalContext,
  handleGetAffectState,
  handleRecordFeeling,
  handleGetPhilosophicalInsights,
  handleResolveThread,
  handleGetReflectionArc,
} from './services/orchestration/mcp-reflection-tools-service.js';
import {
  handleGetBackgroundStatus,
  handleGetHealth,
  handleGetHeartbeatStatus,
  handleGetMemoryScope,
  handleSetMemoryScope,
  handleGetLLMConfig,
  handleConfigureLLM,
  SetMemoryScopeInput,
  ConfigureLLMInput,
} from './services/orchestration/mcp-diagnostics-tools-service.js';
import {
  handleGetHistory,
  handleTemporalContext,
  handleDecomposeGoal,
  handleExploreGraph,
  handleWorkingMemory,
  GetHistoryInput,
  TemporalContextInput,
  DecomposeGoalInput,
  ExploreGraphInput,
  WorkingMemoryInput,
} from './services/orchestration/mcp-history-graph-tools-service.js';
import {
  handleGetMyIdentity,
  handleGetMindWander,
} from './services/orchestration/mcp-identity-tools-service.js';
import {
  handleSearchKatraSkills,
  handleLoadKatraSkill,
  handleListKatraSkills,
  handleRequestSkill,
  handleGetSkillFeedback,
  handleGetSkillActivationContext,
  handleRunOperationalDistillation,
  handleListSkillCandidates,
  handleRecordSkillOutcome,
  handleListSkillFeedback,
  handleRefineSkill,
} from './services/orchestration/mcp-skill-tools-service.js';
import {
  getSemanticMemoryService,
  getCompactionQueueService,
  getMemorySynthesisService,
  getProspectiveMemoryService,
} from './services/memory/knowledge-graph-factory.js';
import { embeddingService } from './services/infrastructure/embedding-service.js';
import { buildScopeFilter, resolveSharedId } from './services/memory/memory-scope-service.js';
import { resolveWriteScope } from './services/memory/write-scope-policy.js';
import { llmService } from './services/infrastructure/llm-service.js';
import { validateMcpKey, isMcpAuthConfigured, validateKatraKey, resolveCallerIdentity, extractPresentedKey, hashApiKey } from './utils/api-key-manager.js';
import { runWithCaller, getCaller, resolveUserId, type CallerIdentity } from './kernel/auth/caller-identity.js';
import { resolveMcpTenant, withMcpTenant } from './middleware/mcp-tenant.js';
import { MemoryIntegrityService } from './services/infrastructure/memory-integrity.js';
import { SleepConsolidationService } from './services/processing/sleep-consolidation-service.js';
import { affectEngine, stimulusFromToolCall } from './services/processing/affect-engine.js';
import { agmtAffectConfig, affectSearch } from './services/integration/agmt-affect-client.js';
import { COGNITIVE_TOOL_DEFS, dispatchCognitiveTool, dispatchSchedulerTool, dispatchUncertaintyTool, dispatchActivationTool } from './services/mission-cognition/mcp-tools.js';
import { cognitiveControlMode, schedulerMode } from './services/mission-cognition/index.js';
import {
  FOCUSED_TOOL_DEFS,
  dispatchFocusedTool,
  focusedImaginationEnabled,
} from './services/processing/focused-consolidation-tools.js';
import {
  IMAGINATION_TOOL_DEFS,
  dispatchImaginationTool,
} from './services/processing/imagination-tools.js';
import {
  CREATIVE_BATON_TOOL_DEFS,
  creativeBatonPromotionEnabled,
  dispatchCreativeBatonTool,
} from './services/processing/creative-baton-tools.js';
// ITER-9 (Phase 7): the observability pair — the metrics read and the ONE
// gated experiment-observation write. Both share FOCUSED_IMAGINATION.
import {
  IMAGINATION_OBSERVABILITY_TOOL_DEFS,
  dispatchImaginationObservabilityTool,
} from './services/processing/imagination-observability-tools.js';
import {
  COGNITIVE_TEAM_TOOL_DEFS,
  cognitiveTeamAllocationEnabled,
  dispatchCognitiveTeamTool,
} from './services/processing/cognitive-team-tools.js';
import { COGNITIVE_TEAM_COLLECTIONS } from './services/processing/cognitive-team-collections.js';
import { verifyAssignment } from './services/processing/cognitive-mode-service.js';
import {
  effectivePersonalityConfig,
  perIdentityPersonalityEnabled,
  resolvePersonalityConfig,
} from './services/orchestration/personality-config-service.js';
// ITER-11 (§6.2): the deprecation telemetry of the legacy global record.
import { notePersonalityDeprecation } from './services/orchestration/personality-deprecation-telemetry.js';

const SCHEDULER_TOOL_NAMES = ['create_cognitive_work_item', 'get_cognitive_queue', 'explain_scheduler_decision'];
const UNCERTAINTY_TOOL_NAMES = [
  'list_uncertainties', 'evaluate_triggers', 'trace_assumption_dependencies',
  'invalidate_decision', 'propose_experiment', 'record_experiment_result',
  'get_trigger_report', 'create_blind_work_item', 'record_trigger_outcome',
  'get_hypothesis_diversity',
];
import { SelfModelService } from './services/processing/self-model-service.js';
import { scanCodebase, classifyChanges } from './services/code-graph/codebase-scanner.js';
import { extractFile } from './services/code-graph/codebase-extractor.js';
import { CodeGraphSync } from './services/code-graph/code-graph-sync.js';
import { resolveCrossFileCalls } from './services/code-graph/cross-file-resolver.js';
import { ManifestStore } from './services/code-graph/manifest-store.js';
import { ScanCodebaseInput, SyncCodeGraphInput, CodeGraphStatusInput, resolveAllowedCodeGraphRoot, getAllowedCodeGraphRoots } from './services/code-graph/tool-schemas.js';
import { escape_regex } from './utils/regex-escape.js';
import type { FileExtraction, FileState } from './services/code-graph/types.js';
import { createVaultStore, type VaultStore } from './services/vault/store.js';
import { createCapability } from './services/vault/capability.js';
import { createAuthService } from './services/vault/auth.js';

dotenv.config();

// ── Tenant identity ────────────────────────────────────────────────
// F1 (identity separation): the effective user_id is derived from the CALLER
// (resolved from loopback / the presented API key), not from a process-wide
// default. Trusted callers (loopback, admin key) may supply user_id in the
// input; untrusted callers are ALWAYS bound to their own user_id (input
// ignored — the IDOR boundary is unchanged). The implementation lives in the
// kernel at src/kernel/auth/caller-identity.ts and is re-exported here so
// existing importers keep working unchanged.
export { resolveUserId };

// ── Authentication ─────────────────────────────────────────────────

/**
 * Auth gate for MCP HTTP requests. Returns true only for loopback callers or
 * callers whose presented key maps to an identity via resolveCallerIdentity()
 * (client_keys-mapped, legacy env keys, admin key). Valid-but-unmapped keys
 * are rejected loudly with an explanatory log line.
 */
export async function validateAuth(
  req: IncomingMessage,
  preResolved?: CallerIdentity | null,
): Promise<boolean> {
  // Fail closed: an unconfigured auth state must never admit remote callers.
  // Local dev keeps working through the loopback identity resolved below
  // (resolveCallerIdentity treats loopback as the trusted local machine), not
  // through a blanket bypass. A non-loopback caller still needs a mapped key
  // even when no key material has been provisioned.
  // Loopback-only bypass — host-side tools (bridge hook, CLI scripts) are trusted.
  // NOTE: private-range bypasses were removed deliberately (2026-08-17): Docker
  // port publishing masquerades ALL external callers (LAN included) behind the
  // bridge gateway IP, so an IP-range bypass defeats key auth on the published
  // port. Containerized consumers must authenticate with a mapped key.
  const identity =
    preResolved !== undefined
      ? preResolved
      : await resolveCallerIdentity({ socket: req.socket, headers: req.headers });
  if (identity) return true;

  // Rejected — explain why. The sha256 prefix (first 8 hex chars) of the
  // presented key is logged for cutover diagnostics: it identifies WHICH
  // key a remote machine is presenting without ever leaking usable key
  // material (8 hex chars ≈ 32 bits, and the full hash is salted storage).
  // Headers only — the query-string carrier was retired (keys in URLs leak
  // into logs and proxies).
  const token = extractPresentedKey(req.headers);
  const presentedPrefix = token ? hashApiKey(token).slice(0, 8) : 'none';
  if (token && validateMcpKey(token)) {
    console.warn(
      '🔒 MCP 401: valid API key with no caller identity mapping — rejected. ' +
        `presented-key sha256 prefix: ${presentedPrefix} ` +
        '(client_keys maps key hashes to user_ids; this key validates but is not mapped)',
    );
  } else {
    console.warn(`🔒 MCP 401: unrecognized or missing API key — rejected. presented-key sha256 prefix: ${presentedPrefix}`);
  }
  return false;
}

/**
 * Admin-level auth — requires KATRA_API_KEY (not MCP_API_KEY) in the
 * Authorization header only (query-string tokens are retired).
 * Used for high-privilege operations: memory scope changes, LLM config.
 */
function validateAdminAuth(authHeader?: string): boolean {
  return !!authHeader && authHeader.startsWith('Bearer ') && validateKatraKey(authHeader.slice(7));
}

// ── CLI flags ──────────────────────────────────────────────────────

const USE_STDIO = process.argv.includes('--stdio');

function getMcpPort(): number {
  return parseInt(
    process.argv
      .find((a, i) => a === '--port' && process.argv[i + 1])
      ? process.argv[process.argv.indexOf('--port') + 1]
      : process.env.MCP_PORT || '3100'
  );
}
/** Default bind address — loopback, matching the REST entrypoint's HOST default. */
export const DEFAULT_MCP_HOST = '127.0.0.1';

export function getMcpHost(): string {
  return process.argv.includes('--host')
    ? process.argv[process.argv.indexOf('--host') + 1] || DEFAULT_MCP_HOST
    : process.env.MCP_HOST || DEFAULT_MCP_HOST;
}

// ── Initialize services ────────────────────────────────────────────

async function initializeServices(): Promise<void> {
  const identityName = await getAgentIdentityName();
  console.error(`🔧 Initializing ${identityName} MCP Server v3.0...`);

  // Shared composition-root boot: MongoDB (+ migrations / index providers),
  // API keys / client keys / memory-scope pin, identity, Redis, DB LLM config
  // and embedding warm-up. Idempotent — when the REST entrypoint already
  // booted in this process this returns the cached result.
  try {
    const boot = await bootstrapKernel();
    console.error(boot.mongoConnected ? '  ✅ MongoDB connected' : '  ⚠️ MongoDB connection failed — service limited');
    if (isMcpAuthConfigured()) {
      console.error(`🔐 MCP authentication ENABLED (via stored key hash or configured key)`);
    } else {
      console.error(
        '  🔒 MCP authentication NOT configured — remote callers are rejected (fail closed); loopback only',
      );
    }
    console.error(boot.redisConnected ? '  ✅ Redis connected' : '  ⚠️ Redis connection failed — caching limited');
    console.error(boot.embeddingsReady ? '  ✅ Embedding service ready' : '  ⚠️ Embedding service unavailable — keyword search only');
  } catch (e) {
    // Never swallow a bootstrap failure: a partially booted process can leave
    // auth unprovisioned. Fail closed by propagating so the server refuses to
    // start instead of serving with degraded security.
    console.error('  ❌ Bootstrap failed — refusing to start MCP server:', e instanceof Error ? e.message : e);
    throw e;
  }

  console.error(`✅ MCP Memory Server ready (v3.0 — ${identityName} Cognitive Memory)`);
}

// ── Zod schemas ────────────────────────────────────────────────────

const GetMemoryScopeInput = z.object({}).describe('Get current memory scope settings');

const GetLLMConfigInput = z.object({}).describe('Get current LLM configuration (API key is masked)');

const TemporalRecallInput = z.object({
  user_id: z.string().describe('User ID to query events for'),
  from: z.string().optional().describe('ISO 8601 start date (defaults to 24h ago)'),
  to: z.string().optional().describe('ISO 8601 end date (defaults to now)'),
  limit: z.number().int().min(1).max(200).optional().default(50).describe('Max events'),
  event_type: z.string().optional().describe('Filter by event type'),
  role: z.enum(['user', 'assistant']).optional().describe('Filter by role'),
});

const TemporalSearchInput = z.object({
  user_id: z.string().describe('User ID'),
  query: z.string().min(1).describe('Search query (keywords)'),
  limit: z.number().int().min(1).max(50).optional().default(20),
});

const TimeBlockSummariesInput = z.object({
  user_id: z.string().describe('User ID'),
  from: z.string().optional().describe('ISO 8601 start date (defaults to 30 days ago)'),
  to: z.string().optional().describe('ISO 8601 end date (defaults to now)'),
  block_type: z.enum(['day', 'week', 'month']).optional().describe('Time block granularity'),
  limit: z.number().int().min(1).max(50).optional().default(20),
});

const SummarizeTimeBlocksInput = z.object({
  user_id: z.string().describe('User ID'),
  block_type: z.enum(['day', 'week', 'month']).optional().default('week'),
  lookback_days: z.number().int().min(1).max(365).optional().default(90),
  max_blocks: z.number().int().min(1).max(52).optional().default(20),
  dry_run: z.boolean().optional().default(false),
});

const DetectPatternsInput = z.object({
  user_id: z.string().describe('User ID'),
  lookback_weeks: z.number().int().min(1).max(52).optional().default(12),
  min_confidence: z.number().min(0).max(1).optional().default(0.5),
  dormant_threshold_days: z.number().int().min(1).max(365).optional().default(14),
});

const GetJournalInput = z.object({
  user_id: z.string().describe('User ID'),
  source: z.enum(['auto', 'manual', 'all']).optional().default('all'),
  limit: z.number().int().min(1).max(50).optional().default(20),
});

const StoreJournalInput = z.object({
  user_id: z.string().describe('User ID'),
  shared_id: z.string().optional().describe('Optional shared ID for communal memory (used in shared/hybrid mode)'),
  entry: z.string().min(1).max(4000, 'Journal entry too long — keep under 4000 characters').describe('Journal entry text'),
  source: z.enum(['manual', 'system']).optional().default('manual'),
  tags: z.array(z.string()).optional().describe('Optional tags'),
});

const ListMissionsInput = z.object({
  user_id: z.string().describe('User ID'),
  limit: z.number().int().min(1).max(50).optional().default(10),
});

const GetMissionInput = z.object({
  user_id: z.string().describe('User ID'),
  mission_id: z.string().describe('Mission ID'),
});

const CreateMissionInput = z.object({
  user_id: z.string().describe('User ID'),
  shared_id: z.string().optional().describe('Optional shared ID for communal memory (used in shared/hybrid mode)'),
  goal: z.string().min(1).describe('Mission goal'),
  title: z.string().optional(),
  tasks: z.array(z.string()).optional(),
});

const UpdateMissionTaskInput = z.object({
  user_id: z.string().describe('User ID'),
  mission_id: z.string().describe('Mission ID'),
  task_id: z.string().describe('Task ID'),
  status: z.enum(['pending', 'in_progress', 'completed', 'blocked']),
});

const GetBackgroundStatusInput = z.object({});

// ── New tool schemas (gap closure) ────────────────────────

const GetAutoJournalInput = z.object({
  user_id: z.string().describe('User ID'),
  limit: z.number().int().min(1).max(50).optional().default(20),
  since: z.string().optional().describe('ISO 8601 date to filter entries after'),
});

const GetTransactionLogInput = z.object({
  user_id: z.string().optional().describe('Filter by user ID'),
  action: z.string().optional().describe('Filter by action type (e.g., heartbeat_run, autonomous_tick)'),
  limit: z.number().int().min(1).max(100).optional().default(50),
  since: z.string().optional().describe('ISO 8601 date to filter entries after'),
});

const GetHeartbeatStatusInput = z.object({});

const ListAssetsInput = z.object({
  user_id: z.string().optional().describe('Filter by uploader user ID'),
  limit: z.number().int().min(1).max(100).optional().default(20),
  content_type: z.string().optional().describe('Filter by MIME type prefix (e.g., image/)'),
});

// ── Katra Vault input schemas (F3) ───────────────────────────────
// Zod enforces types only; content rules (name length/slash, value
// non-empty, kind allow-list) are enforced by the vault store with static
// 'vault: …' errors, so no submitted value can echo through a tool error.
const VaultPutSecretInput = z.object({
  name: z.string().describe('Secret name (<= 128 chars, no "/")'),
  value: z.string().describe('Secret value — never returned by any tool or route'),
  scope: z.enum(['private', 'team']).optional().describe("Defaults to 'private'"),
  service: z.string().nullable().optional().describe('Service linking, e.g. agentmail'),
  kind: z.enum(['api_key', 'password', 'token', 'totp_secret', 'env']).optional().describe("Defaults to 'api_key'"),
  aclReaders: z.array(z.string()).optional().describe('Extra readers (trusted callers only)'),
  ownerUserId: z.string().optional().describe('Owner override — honored only for trusted callers; ignored otherwise'),
});

const VaultListSecretsInput = z.object({});

const VaultGetSecretInput = z.object({
  secret_id: z.string().min(1).describe('Secret ID, e.g. "agent-a/agentmail-api-key"'),
});

const VaultDeleteSecretInput = z.object({
  secret_id: z.string().min(1).describe('Secret ID to delete'),
});

const VaultRotateSecretInput = z.object({
  secret_id: z.string().min(1).describe('Secret ID to rotate'),
});

const VaultAuditInput = z.object({
  secret_id: z.string().optional().describe('Filter audit rows by secret ID'),
  limit: z.number().int().min(1).max(1000).optional().describe('Max rows (default 100)'),
});

const VaultApproveServiceInput = z.object({
  identity: z.string().min(1).describe('User id the approval is granted to, e.g. "agent-a"'),
  service: z.string().min(1).describe('Service the approval gates, e.g. "agentmail" — "*" grants any service'),
  ttlDays: z.number().int().positive().optional().describe('Grant validity in days (default 30)'),
});

const VaultRevokeApprovalInput = z.object({
  identity: z.string().min(1).describe('User id the approval belongs to'),
  service: z.string().min(1).describe('Service the approval gates'),
});

const VaultListApprovalsInput = z.object({});

// ── F7 capability input schema ───────────────────────────────────
// Types only — the capability core enforces approval, RBAC, SSRF and limit
// rules and returns static blocked reasons, never echoed content.
const VaultHttpInput = z.object({
  secret_id: z.string().min(1).describe('Full secret ID, e.g. "agent-a/agentmail-api-key"'),
  service: z.string().min(1).describe('Approval service name, e.g. "agentmail"'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).describe('HTTP method whitelist'),
  url: z.string().min(1).describe('Absolute https:// URL (port 443, no userinfo)'),
  inject_header: z.string().min(1).optional().describe('Header name the resolved secret is injected into, e.g. "Authorization". Optional when body or body_template carries the injection target'),
  inject_scheme: z.string().optional().describe('Optional auth-scheme prefix for the header value (e.g. "Bearer" → "Bearer <secret>"); absent → raw secret'),
  body: z.string().optional().describe('Optional request body (string), passed through untouched. Mutually exclusive with body_template'),
  body_template: z.string().optional().describe('Optional request-body template: every {{secret}} token is replaced with the resolved secret; nothing else is substituted. Mutually exclusive with body'),
  headers: z.record(z.string(), z.string()).optional().describe('Optional extra request headers (allowlisted names only, e.g. content-type, user-agent, x-ig-app-id). Values are caller text — the secret is never substituted into them'),
}).refine(
  (v) =>
    (v.inject_header !== undefined && v.inject_header.length > 0) ||
    v.body !== undefined ||
    v.body_template !== undefined,
  {
    message: 'provide at least one injection target: inject_header, body_template, or body',
  },
);

const VaultInstagramLoginInput = z.object({
  secret_id: z.string().min(1).optional().describe('Full secret ID holding the IG account password (required for a fresh login; optional when session is provided for reuse)'),
  service: z.string().min(1).describe('Approval service name, e.g. "Instagram katra account"'),
  username: z.string().min(1).max(128).describe('IG account username (plaintext by design, e.g. "katra5432")'),
  session: z.string().optional().describe('Optional previously-saved instagrapi settings JSON for session reuse — rehydrates without the password; falls back to a fresh password login (secret_id) when the session is expired'),
}).refine((v) => v.secret_id !== undefined || v.session !== undefined, {
  message: 'provide secret_id or session',
});

// ── F9 auth tool input schemas ──────────────────────────────────
// Types only — content rules live in the auth service with static reason
// strings; the otpauth URI and the raw session token are returned exactly
// once and are never stored or logged in plaintext.
const AuthEnrollTotpInput = z.object({
  identity: z.string().min(1).describe('Identity to enroll TOTP for (operator may name any identity; others enroll only themselves)'),
  issuer: z.string().optional().describe('otpauth issuer label (default "Katra")'),
  totp_code: z.string().optional().describe('Current TOTP code (required when re-enrolling an existing TOTP factor)'),
});

const AuthIssueSessionInput = z.object({
  identity: z.string().optional().describe('Identity the session is for (defaults to the caller; operator may issue for others)'),
  totp_code: z.string().min(1).describe('Current 6-digit TOTP code from the identity\'s authenticator'),
});

const AuthRevokeSessionInput = z.object({
  token_hash: z.string().optional().describe('SHA-256 token hash or its prefix (>= 8 chars) of the session to revoke'),
});

const AuthSessionStatusInput = z.object({});

// ── Tool definitions ───────────────────────────────────────────────

const tools = [
  // ── Core Memory ───────────────────────────────────────────
  {
    name: 'store_memory',
    description: 'Store a new memory (fact, preference, insight, or event) into the long-term semantic memory. Returns confirmation with stored ID.',
    inputSchema: zodToJsonSchema(StoreMemoryInput) as Record<string, unknown>,
  },
  {
    name: 'retract_memory',
    description: 'Retract a previously stored memory by ID. The memory is marked as retracted and excluded from search_memories and vector_search results by default. Retracted memories remain in the database for full auditability. Use include_retracted=true in search tools to view them. Retraction requires a reason (stored as audit trail) and optionally accepts a superseding memory ID to create a correction chain.',
    inputSchema: zodToJsonSchema(RetractMemoryInput) as Record<string, unknown>,
  },
  {
    name: 'search_memories',
    description: 'Search episodic and semantic memories using keyword search. Returns relevant past events, facts, and knowledge nodes. Use for "what do I know about X" or "find discussions about Y".',
    inputSchema: zodToJsonSchema(SearchMemoriesInput) as Record<string, unknown>,
  },
  {
    name: 'vector_search',
    description: 'Search memories using semantic vector similarity. Finds conceptually related memories even when keywords do not match (e.g., "containerization" matches "Docker strategy"). Falls back to keyword search if vector model unavailable.',
    inputSchema: zodToJsonSchema(VectorSearchInput) as Record<string, unknown>,
  },
  {
    name: 'get_conversation_history',
    description: 'Retrieve the raw conversation history for a given session ID. Returns chronologically ordered events.',
    inputSchema: zodToJsonSchema(GetHistoryInput) as Record<string, unknown>,
  },
  // ── Temporal Memory ───────────────────────────────────────
  {
    name: 'temporal_recall',
    description: 'Query episodic events within a date/time range. Use for "what happened last week" or "show me messages from May". Returns events sorted by timestamp descending.',
    inputSchema: zodToJsonSchema(TemporalRecallInput) as Record<string, unknown>,
  },
  {
    name: 'temporal_search',
    description: 'Search episodic events by keyword with time context. Use for "find conversations about the trading bot" or "search for bug discussions". Uses text index with regex fallback.',
    inputSchema: zodToJsonSchema(TemporalSearchInput) as Record<string, unknown>,
  },
  {
    name: 'get_time_block_summaries',
    description: 'Query LLM-generated time-block summaries. Returns pre-computed AI summaries of conversation activity by day, week, or month. Use for "what was the summary of last week"s discussions".',
    inputSchema: zodToJsonSchema(TimeBlockSummariesInput) as Record<string, unknown>,
  },
  {
    name: 'summarize_time_blocks',
    description: 'Trigger LLM summarization of conversation activity across time blocks (day/week/month). Generates AI summaries of what happened in each period. Use dry_run=true to preview without storing.',
    inputSchema: zodToJsonSchema(SummarizeTimeBlocksInput) as Record<string, unknown>,
  },
  {
    name: 'detect_patterns',
    description: 'Detect temporal patterns in user activity: recurring topics (e.g., "every Monday you work on X"), session rhythm (most active days), topic regressions (old issues resurfacing), and dormant topics (things you haven\'t mentioned in a while).',
    inputSchema: zodToJsonSchema(DetectPatternsInput) as Record<string, unknown>,
  },
  {
    name: 'get_temporal_context',
    description: 'Get the current temporal context for a session including recent events, working memory state, and session metadata. Use before responding to understand the user\'s current context.',
    inputSchema: zodToJsonSchema(TemporalContextInput) as Record<string, unknown>,
  },
  // ── Journal ───────────────────────────────────────────────
  {
    name: 'get_journal',
    description: 'Read agent journal entries (auto-generated insights or manual reflections). Filter by source: auto (distilled from conversations), manual (JOURNAL: directives), or all.',
    inputSchema: zodToJsonSchema(GetJournalInput) as Record<string, unknown>,
  },
  {
    name: 'store_journal',
    description: 'Write a journal entry to the agent\'s memory. Stores a reflective insight, observation, or note that will be retrievable in future conversations. Use for distilling learnings from interactions.',
    inputSchema: zodToJsonSchema(StoreJournalInput) as Record<string, unknown>,
  },
  // ── Goal/Mission Memory ───────────────────────────────────
  {
    name: 'list_missions',
    description: 'List all missions (goals) for a user. Shows mission status, progress, task counts, and creation date. Use to see what goals the user is currently working on.',
    inputSchema: zodToJsonSchema(ListMissionsInput) as Record<string, unknown>,
  },
  {
    name: 'get_mission',
    description: 'Get full mission details including the task tree, self-journal entries, progress summary, and all metadata for a specific mission by ID.',
    inputSchema: zodToJsonSchema(GetMissionInput) as Record<string, unknown>,
  },
  {
    name: 'create_mission',
    description: 'Create a new mission (goal) with optional task breakdown. Returns the mission ID. Use this when the user wants to start a new project or track a goal.',
    inputSchema: zodToJsonSchema(CreateMissionInput) as Record<string, unknown>,
  },
  {
    name: 'update_mission_task',
    description: 'Update the status of a task within a mission. Status can be: pending, in_progress, completed, or blocked.',
    inputSchema: zodToJsonSchema(UpdateMissionTaskInput) as Record<string, unknown>,
  },
  // ── PFC Goal Manager ──────────────────────────────────────
  {
    name: 'decompose_goal',
    description: 'Decompose a goal into a dependency-ordered subtask graph. The Goal Manager (PFC proxy) uses LLM to break the goal into 3-7 subtasks with dependencies, then returns the next unblocked action. Use for planning multi-step work.',
    inputSchema: zodToJsonSchema(DecomposeGoalInput) as Record<string, unknown>,
  },
  // ── Diagnostics ───────────────────────────────────────────
  {
    name: 'get_memory_diagnostics',
    description: 'Get comprehensive memory system diagnostics: document counts by collection, processing backlog size, embedding coverage, index status, and overall health.',
    inputSchema: zodToJsonSchema(GetMemoryDiagnosticsInput) as Record<string, unknown>,
  },
  {
    name: 'get_background_status',
    description: 'Check background processor status: queue depth, last run time, processing interval, and any errors.',
    inputSchema: zodToJsonSchema(GetBackgroundStatusInput) as Record<string, unknown>,
  },
  {
    name: 'get_health',
    description: 'Check the health of all backend services: MongoDB, Redis, LLM, and embedding model status.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  // ── Knowledge Graph ───────────────────────────────────────
  {
    name: 'explore_graph',
    description: 'Explore the knowledge graph: nodes (entities) and edges (relationships) extracted from conversations via LLM compaction. Use to traverse entity-relationship connections, find related concepts, or see what Katra has learned.',
    inputSchema: zodToJsonSchema(ExploreGraphInput) as Record<string, unknown>,
  },
  // ── Working Memory ────────────────────────────────────────
  {
    name: 'working_memory',
    description: 'Read, store, or delete short-term working memory for a session. Working memory lives in Redis for <5ms access and holds temporary context, variables, and recent items. Use action=get to retrieve, action=store to add, action=delete to clear.',
    inputSchema: zodToJsonSchema(WorkingMemoryInput) as Record<string, unknown>,
  },
  // ── Auto Journal ──────────────────────────────────────────
  {
    name: 'get_auto_journal',
    description: 'Query auto-generated journal entries distilled from conversations by Katra\'s self-reflection loop. These are different from manual journal entries — they contain AI-distilled insights, patterns, and observations.',
    inputSchema: zodToJsonSchema(GetAutoJournalInput) as Record<string, unknown>,
  },
  // ── Transaction Log ───────────────────────────────────────
  {
    name: 'get_transaction_log',
    description: 'Query the audit trail of Katra\'s actions: heartbeat runs, autonomous ticks, tool executions, and system events. Use for debugging or reviewing what the agent did and when.',
    inputSchema: zodToJsonSchema(GetTransactionLogInput) as Record<string, unknown>,
  },
  // ── Heartbeat Status ──────────────────────────────────────
  {
    name: 'get_heartbeat_status',
    description: 'Check the heartbeat scheduler status: whether it\'s running, last run time/result, next scheduled run, interval, and recent run history.',
    inputSchema: zodToJsonSchema(GetHeartbeatStatusInput) as Record<string, unknown>,
  },
  // ── Assets ────────────────────────────────────────────────
  {
    name: 'list_assets',
    description: 'List uploaded assets stored in MinIO (images, files, documents). Returns asset IDs, filenames, content types, sizes, and upload dates.',
    inputSchema: zodToJsonSchema(ListAssetsInput) as Record<string, unknown>,
  },
  // ── Memory Scope ─────────────────────────────────────────
  {
    name: 'get_memory_scope',
    description: 'Get the current memory scope settings: mode (personal/shared/hybrid), shared_id, and visible user IDs.',
    inputSchema: zodToJsonSchema(GetMemoryScopeInput) as Record<string, unknown>,
  },
  {
    name: 'set_memory_scope',
    description: 'Set memory scope mode and configuration. Modes: personal (isolated by user_id), shared (communal via shared_id), hybrid (personal + shared + other users).',
    inputSchema: zodToJsonSchema(SetMemoryScopeInput) as Record<string, unknown>,
  },
  {
    name: 'get_llm_config',
    description: 'Get the current LLM provider configuration. Shows provider name, base URL, model, and whether the service is available. API key is masked.',
    inputSchema: zodToJsonSchema(GetLLMConfigInput) as Record<string, unknown>,
  },
  {
    name: 'configure_llm',
    description: 'Configure the LLM provider for semantic memory extraction, auto-journaling, and summaries. Reconfigures the live service without restart. The agent can call this to self-configure during setup.',
    inputSchema: zodToJsonSchema(ConfigureLLMInput) as Record<string, unknown>,
  },
  // ── Sleep Consolidation / Reflection ─────────────────────────
  {
    name: 'get_daily_reflection',
    description: 'Get the most recent reflective journal entry from sleep consolidation — the AI\'s introspective narrative for a period (daily, weekly, or monthly).',
    inputSchema: zodToJsonSchema(z.object({
      period_type: z.enum(['daily', 'weekly', 'monthly']).optional().default('daily'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_emotional_context',
    description: 'Get the emotional/reflective context for an entity — how the AI "feels" about a person, project, tool, or concept based on accumulated reflections. Returns the entity\'s emotional signature and all related emotional edges.',
    inputSchema: zodToJsonSchema(z.object({
      entity_name: z.string().describe('The entity name to get emotional context for'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_affect_state',
    description: 'The LIVE affective state: six band powers with the derived frontal asymmetry, valence, arousal, entropy and intensity, plus the recent trajectory and which stimulus channels moved it. Distinct from get_emotional_context (accumulated reflection) and get_daily_reflection (last night\'s summary) — this is now, and it is the same signature pinned to your memories in the acoustic store.',
    inputSchema: zodToJsonSchema(z.object({
      trail: z.number().int().min(0).max(50).optional().default(20)
        .describe('how many recent points to return (0 for none)'),
      format: z.enum(['full', 'compact']).optional().default('full')
        .describe('full = a readable report; compact = one JSON line (for a prompt bridge)'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'record_feeling',
    description: 'State how you feel, deliberately, as valence (-1..+1) and arousal (0..1). It BLENDS the streaming state a third of the way toward what you report (weight 0.35, at most one report per 60 seconds), so it corrects drift in either direction but never commandeers: report calm and the state actually gets calmer. The lowest arousal the readout can express is about 0.12, so a calmer report lands there. Use it to correct drift, not to perform emotion — the ambient channels (ingested text, tool outcomes, anomalies) are the primary ones. Returns the resulting state so you can see what it did.',
    inputSchema: zodToJsonSchema(z.object({
      valence: z.number().min(-1).max(1).describe('-1 negative .. +1 positive'),
      arousal: z.number().min(0).max(1).describe('0 calm .. 1 activated'),
      note: z.string().optional().describe('optional one-line context (not stored as truth)'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'search_by_feeling',
    description: 'Recall memories by AFFECT ALONE — no words, no entity, no keywords. By default the query is your CURRENT affective state, so the question it answers is "what did I know the last time I felt like this?". Returns the memories whose pinned wave signatures resonate with the state, with their resonance score, the state each was pinned under, and a snippet. This is a state-space lookup: it will not find a memory by topic, and a low resonance means nothing similar in feeling was stored — which is information, not failure.',
    inputSchema: zodToJsonSchema(z.object({
      state: z.union([z.array(z.number()), z.record(z.string(), z.number())]).optional()
        .describe('optional override: six bands as [delta, theta, alpha_l, alpha_r, beta, gamma] or by name. Omit to use your current state.'),
      k: z.number().int().min(1).max(25).optional().default(5),
      min_resonance: z.number().min(0).max(1).optional()
        .describe('admission floor; the store default (0.90) is measured to separate related from unrelated states. Pass 0 to rank without a floor.'),
      include_interference: z.boolean().optional().default(false)
        .describe('also report the wave-store carrier overlap beside each score (it is NOT the ranking key)'),
      include_content: z.boolean().optional().default(true).describe('attach a content snippet'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_philosophical_insights',
    description: 'Query philosophical insights derived from reflection — abstracted principles and realizations that have emerged across sleep consolidation periods.',
    inputSchema: zodToJsonSchema(z.object({
      domain: z.string().optional().describe('Filter by domain (engineering, relationships, self, etc.)'),
      status: z.enum(['emerging', 'strengthening', 'stable', 'challenged']).optional(),
      limit: z.number().int().min(1).max(50).optional().default(10),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_unresolved_threads',
    description: 'Get currently unresolved questions, tensions, and incomplete thoughts that persist across reflection periods — the open loops in the agent\'s consciousness.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'resolve_thread',
    description: 'Resolve an unresolved thread by its exact text. Marks the thread as resolved so it no longer appears in get_unresolved_threads and stops being re-allocated by the heartbeat.',
    inputSchema: zodToJsonSchema(z.object({
      thread_text: z.string().describe('Exact text of the unresolved thread to resolve'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_reflection_arc',
    description: 'Trace the emotional trajectory for an entity over time — how feelings and attitudes have evolved across reflection periods. Returns a timeline of emotional signatures.',
    inputSchema: zodToJsonSchema(z.object({
      entity_name: z.string().describe('The entity to trace emotional evolution for'),
      user_id: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional().default(10),
    })) as Record<string, unknown>,
  },
  {
    name: 'trigger_reflection',
    description: 'Manually trigger a sleep consolidation run for a specific time period. The AI will gather all memory data from the period and distill it into emotional understanding, philosophical insights, and a reflective narrative.',
    inputSchema: zodToJsonSchema(z.object({
      period_type: z.enum(['daily', 'weekly', 'monthly']).describe('The time period to consolidate'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  // ── Self Model ──────────────────────────────────────────────
  {
    name: 'get_identity_kernel',
    description: 'Get the agent\'s identity kernel — "I am the kind of agent who..." narrative derived from stable philosophical insights. Returns a narrative and top 5 insights sorted by confidence.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    // Self-service identity — every agent's wake ritual calls this with its
    // OWN key; the resolved caller can never see another agent's record.
    name: 'get_my_identity',
    description: 'Who am I? Returns the caller\'s identity record (name, user_id, chosen_by, established). Pinned to the caller\'s own identity — untrusted callers cannot read another agent\'s identity.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_mind_wander',
    description: 'Perform a mind-wandering random walk on the knowledge graph. Starts at a random node and follows edges weighted by relationship strength. Returns the traversal path, an associative narrative, and stores the result as a low-salience episodic event.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_agent_beliefs',
    description: 'Retrieve the caller\'s Theory of Mind beliefs about a specific entity — what propositions the agent believes about that entity, along with confidence and source. Pinned to the caller\'s identity: untrusted callers cannot read another identity\'s beliefs.',
    inputSchema: zodToJsonSchema(z.object({
      entity_name: z.string().describe('The entity name to retrieve beliefs for'),
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_procedural_templates',
    description: 'Get the caller\'s procedural memory templates — tool-call patterns that have been observed frequently enough (>= 5 occurrences) to be considered habitual and that survive a restart. Shows tool name, input shape, frequency, and average success rate. Pinned to the caller\'s identity: untrusted callers cannot read another identity\'s patterns.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_memory_decay_stats',
    description: 'Get memory decay statistics across all memory types — how many memories are active, decaying, or forgotten, with average retrieval strength per type.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_anomaly_report',
    description: 'Get anomaly detection report — counts of normal, suspect, and anomalous memories ingested, quarantined count, and recent anomaly records.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_quarantined_memories',
    description: 'List all currently quarantined memories — memories classified as anomalous at ingestion, excluded from retrieval and reflection until corroborated.',
    inputSchema: zodToJsonSchema(z.object({
      user_id: z.string().optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_salience_state',
    description: 'Get the current attention/salience state — meta-state (exploration/task_execution/reflection/alert/idle), active weights, arousal level, and recent salience score distribution.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  {
    name: 'get_attention_report',
    description: 'Get a comprehensive attention report — how many memories received high/medium/low salience, average scores, current meta-state, and active goals.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  {
    name: 'get_drive_state',
    description: 'Get the current homeostatic drive state — coherence, novelty, connection, and growth drive levels, strengths, and the dominant drive.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  {
    name: 'get_source_trust',
    description: 'Get the trust score for a memory source. Sources accumulate trust from corroboration history (+0.02 per confirm, -0.15 per contradiction).',
    inputSchema: zodToJsonSchema(z.object({
      source_id: z.string().describe('The source identifier to look up'),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_error_report',
    description: 'Get the error monitoring (ACC) report — prediction accuracy, average TD error, surprise rate, and conflict count.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  {
    name: 'get_action_policy',
    description: 'Get the current learned action policy for a state — which actions have the highest Q-values and selection probabilities.',
    inputSchema: zodToJsonSchema(z.object({
      state_key: z.string().describe('The state to query the policy for'),
    })) as Record<string, unknown>,
  },
  // ── Katra Internal Skill Library ──────────────────────────────
  {
    name: 'search_katra_skills',
    description: 'Search the Katra internal skill library for relevant procedural skills. Skills are operational and decision distillations that have been converted to executable procedures. Returns ranked results with relevance scores.',
    inputSchema: zodToJsonSchema(z.object({
      query: z.string().describe('What kind of skill or procedure do you need?'),
      top_k: z.number().int().min(1).max(20).optional().default(10),
      category: z.enum(['operational', 'decision', 'troubleshooting']).optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'load_katra_skill',
    description: 'Load the full SKILL.md content for a specific Katra skill by name. Returns the complete procedural instructions with frontmatter metadata.',
    inputSchema: zodToJsonSchema(z.object({
      name: z.string().describe('The skill name to load (e.g., "deploy-remote-service")'),
    })) as Record<string, unknown>,
  },
  {
    name: 'list_katra_skills',
    description: 'List all available Katra internal skills, optionally filtered by category or lifecycle status.',
    inputSchema: zodToJsonSchema(z.object({
      category: z.enum(['operational', 'decision', 'troubleshooting']).optional(),
      status: z.enum(['observed', 'candidate', 'stable', 'challenged']).optional(),
    })) as Record<string, unknown>,
  },
  {
    name: 'request_skill',
    description: 'Request synthesis of a new skill from Katra\'s operational memory. Queues the request for the operational distillation pipeline (Phase 2). The skill will be auto-generated when enough patterns are observed.',
    inputSchema: zodToJsonSchema(z.object({
      description: z.string().describe('Description of the skill or procedure to synthesize'),
      category: z.enum(['operational', 'decision', 'troubleshooting']).optional().default('operational'),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_skill_feedback',
    description: 'Get the feedback history for a specific Katra skill — how many times it was used, success/failure breakdown, and recent outcome notes.',
    inputSchema: zodToJsonSchema(z.object({
      skill_name: z.string().describe('The skill name to get feedback for'),
    })) as Record<string, unknown>,
  },
  {
    name: 'get_skill_activation_context',
    description: 'Given a task description, return relevant Katra skills ranked by relevance. Implements Path A (context pre-seeding) activation. Paths B and C are stubbed for Phase 3. Use this before complex tasks to discover applicable procedural skills.',
    inputSchema: zodToJsonSchema(z.object({
      task_description: z.string().describe('Describe the task you are about to perform'),
      max_skills: z.number().int().min(1).max(20).optional().default(5),
    })) as Record<string, unknown>,
  },
  // ── Operational Distillation ────────────────────────────────
  {
    name: 'run_operational_distillation',
    description: 'Run the operational distillation pipeline — scan episodic memory for repeatable tool-call patterns, identify candidate skills, and optionally auto-synthesize SKILL.md files. This converts Katra\'s observed procedural patterns into executable skills.',
    inputSchema: zodToJsonSchema(z.object({
      min_observations: z.number().int().min(2).max(20).optional().default(3),
      auto_synthesize: z.boolean().optional().default(true),
    })) as Record<string, unknown>,
  },
  {
    name: 'list_skill_candidates',
    description: 'List candidate skills identified by the operational distillation pipeline — patterns observed but not yet promoted to stable skills.',
    inputSchema: zodToJsonSchema(z.object({})) as Record<string, unknown>,
  },
  {
    name: 'record_skill_outcome',
    description: 'Record the outcome of using a Katra skill. Call this after completing a task where you used a loaded skill. Tracks success/failure, persists to MongoDB, and updates the skill\'s confidence score. The feedback loop enables automatic skill refinement.',
    inputSchema: zodToJsonSchema(z.object({
      skill_name: z.string().describe('The skill name (e.g., "deploy-remote-service")'),
      outcome: z.enum(['success', 'partial', 'failure']).describe('Was the skill helpful?'),
      notes: z.string().optional().describe('What worked or what went wrong'),
      task_description: z.string().optional().describe('What task were you performing when you used this skill?'),
    })) as Record<string, unknown>,
  },
  {
    name: 'list_skill_feedback',
    description: 'List detailed feedback records from MongoDB for a specific skill — each record includes session, outcome, confidence delta, notes, and timestamp. Supports pagination.',
    inputSchema: zodToJsonSchema(z.object({
      skill_name: z.string().describe('The skill name to get feedback for'),
      limit: z.number().int().min(1).max(100).optional().default(20),
      offset: z.number().int().min(0).optional().default(0),
    })) as Record<string, unknown>,
  },
  {
    name: 'refine_skill',
    description: 'Refine a challenged or degraded skill using LLM analysis of its feedback history. Generates an improved SKILL.md incorporating lessons from failures. The old version is backed up as SKILL.md.bak.',
    inputSchema: zodToJsonSchema(z.object({
      skill_name: z.string().describe('The skill name to refine'),
    })) as Record<string, unknown>,
  },
  // ── Native Code Graph ────────────────────────────────────────
  {
    name: 'scan_codebase',
    description: 'Scan a local codebase directory (file discovery with .gitignore/.katraignore rules) and report what changed vs the last scan (added/modified/deleted/unchanged). Does NOT write to the knowledge graph. Use before sync_code_graph to preview changes, or to expand Katra\'s view of a codebase it is working on.',
    inputSchema: zodToJsonSchema(ScanCodebaseInput) as Record<string, unknown>,
  },
  {
    name: 'sync_code_graph',
    description: 'Scan a codebase, extract structure (classes, functions, methods, imports, calls) with tree-sitter, and merge it into the Katra knowledge graph. Deleted files are retracted. Returns counts of nodes/edges upserted and retracted.',
    inputSchema: zodToJsonSchema(SyncCodeGraphInput) as Record<string, unknown>,
  },
  {
    name: 'code_graph_status',
    description: 'Report the current state of a codebase in the Katra knowledge graph: node/edge counts and last sync time for the given root.',
    inputSchema: zodToJsonSchema(CodeGraphStatusInput) as Record<string, unknown>,
  },
  // ── Katra Vault (F3) ────────────────────────────────────────
  {
    name: 'vault_put_secret',
    description: 'Store a secret in the Katra Vault. OPERATOR ONLY: untrusted callers are rejected with \'operator only\'. Secrets are sealed with a per-secret DEK (F1) and never leave the vault: this tool returns only {secret_id, created}.',
    inputSchema: zodToJsonSchema(VaultPutSecretInput) as Record<string, unknown>,
  },
  {
    name: 'vault_list_secrets',
    description: 'List vault secrets visible to the caller as redacted metadata (no values, no envelopes). Untrusted callers see their own private secrets plus team secrets; trusted callers see everything.',
    inputSchema: zodToJsonSchema(VaultListSecretsInput) as Record<string, unknown>,
  },
  {
    name: 'vault_get_secret',
    description: 'Get REDACTED metadata for one vault secret: {secret_id, name, scope, service, length, last_used_at, status, value: \'<redacted>\'}. The plaintext value is never returned — only its character length.',
    inputSchema: zodToJsonSchema(VaultGetSecretInput) as Record<string, unknown>,
  },
  {
    name: 'vault_delete_secret',
    description: 'Delete a vault secret (owner or trusted operator only). Returns {deleted}. The audit trail keeps a value-free delete row.',
    inputSchema: zodToJsonSchema(VaultDeleteSecretInput) as Record<string, unknown>,
  },
  {
    name: 'vault_rotate_secret',
    description: 'Rotate a vault secret (owner or trusted operator only): re-seals the same value with a FRESH DEK and resets rotation_due_at (+30 days). Returns {rotated}. Requires the master key.',
    inputSchema: zodToJsonSchema(VaultRotateSecretInput) as Record<string, unknown>,
  },
  {
    name: 'vault_audit',
    description: 'Query the vault audit trail (value-free rows: at, actor, action, secret_id, service, outcome). Untrusted callers see only rows they produced; trusted callers see all rows. Newest first, default limit 100.',
    inputSchema: zodToJsonSchema(VaultAuditInput) as Record<string, unknown>,
  },
  // ── Katra Vault approvals (F6) ───────────────────────────────
  {
    name: 'vault_approve_service',
    description: 'Grant (or extend) a per-service vault approval for an identity. OPERATOR ONLY: untrusted callers are rejected with \'operator only\' before any store work. {identity, service, ttlDays?} → {granted, approval}. The approval ledger carries no secret values.',
    inputSchema: zodToJsonSchema(VaultApproveServiceInput) as Record<string, unknown>,
  },
  {
    name: 'vault_revoke_approval',
    description: 'Revoke an active per-service vault approval for (identity, service). OPERATOR ONLY: untrusted callers are rejected with \'operator only\' before any store work. {identity, service} → {revoked}.',
    inputSchema: zodToJsonSchema(VaultRevokeApprovalInput) as Record<string, unknown>,
  },
  {
    name: 'vault_list_approvals',
    description: 'List vault approvals caller-scoped: untrusted callers see only rows for their own identity; trusted callers see all rows. Each row: identity, service, granted_by, granted_at, expires_at, revoked_at, status (active/revoked/expired). No arguments.',
    inputSchema: zodToJsonSchema(VaultListApprovalsInput) as Record<string, unknown>,
  },
  // ── Katra Vault capability (F7) ───────────────────────────────
  {
    name: 'vault_http',
    description: 'APPROVAL-GATED server-side secret use (the ONLY way a secret is ever used): opens the secret under the caller\'s RBAC scope and injects it into ONE outbound https:// request — as a single named request header (inject_header, optionally inject_scheme-prefixed) and/or by replacing every {{secret}} token in body_template with the secret value — and returns {status, body, setCookies?} — or {status: 0, blocked: {reason}} when refused (no active approval, secret not available, SSRF guard, method/port/scheme, header allowlist, body/body_template conflict, no injection target, limits, timeout). inject_header is OPTIONAL when body or body_template carries the injection target — body-only flows (e.g. form-encoded logins) never put the secret in a header. setCookies carries upstream Set-Cookie session material only. Extra headers are allowlisted names with caller text. The secret NEVER appears in results, errors, logs, or audit rows.',
    inputSchema: zodToJsonSchema(VaultHttpInput) as Record<string, unknown>,
  },
  {
    name: 'vault_instagram_login',
    description: 'APPROVAL-GATED typed server-side Instagram login (fresh login or session reuse): the vault opens the IG account password under the caller\'s RBAC scope and hands it ONLY to the server-side instagrapi driver (which performs Instagram\'s client-encrypted login itself) — the plaintext password never enters an LLM, a request body, results, errors, logs, or audit rows. A previously-saved session (instagrapi settings JSON, passed via `session`) rehydrates the client WITHOUT the password; when the session is expired the capability falls back to a fresh password login using `secret_id`. Returns session material only: {ok, username, userIdPk?, sessionid?, csrftoken?, session?} or {ok: false, blocked: {reason}} (no active approval, secret not available, session expired and no secret available, driver not configured, login failed). The returned session/sessionid/csrftoken are session credentials — treat them with the same care as the secret and never log them.',
    inputSchema: zodToJsonSchema(VaultInstagramLoginInput) as Record<string, unknown>,
  },
  // ── Katra Vault agent auth (F9) ───────────────────────────────
  {
    name: 'auth_enroll_totp',
    description: 'Enroll an identity for TOTP agent auth. OPERATOR ONLY: untrusted callers are rejected with \'operator only\'. Generates a fresh RFC 6238 secret, seals it encrypted in the vault (kind totp_secret, private to the target identity), and returns the otpauth:// QR URI — which is shown EXACTLY ONCE at enrollment and never returned again.',
    inputSchema: zodToJsonSchema(AuthEnrollTotpInput) as Record<string, unknown>,
  },
  {
    name: 'auth_issue_session',
    description: 'Issue a short-lived session token against a valid TOTP code (RFC 6238, ±1 step, replay-guarded). Returns {issued, token, expires_at} — the raw token is returned EXACTLY once; only its SHA-256 hash is stored. Errors are static: \'operator only\', \'not enrolled\', \'invalid TOTP code\'.',
    inputSchema: zodToJsonSchema(AuthIssueSessionInput) as Record<string, unknown>,
  },
  {
    name: 'auth_revoke_session',
    description: 'Revoke a session by its SHA-256 token hash or a hash prefix (>= 8 chars). Callers may revoke their own sessions; operators may revoke any. Returns {revoked: count}.',
    inputSchema: zodToJsonSchema(AuthRevokeSessionInput) as Record<string, unknown>,
  },
  {
    name: 'auth_session_status',
    description: 'List the caller\'s auth sessions (created_at, expires_at, revoked_at). Operators see all identities\' sessions with the identity included. No arguments.',
    inputSchema: zodToJsonSchema(AuthSessionStatusInput) as Record<string, unknown>,
  },
];

// ── Long-horizon cognitive control plane (local testing, no-publish branch) ──
// Registered only when COGNITIVE_CONTROL_ENABLED != off (default write since Phase 4).
// The Phase-4 scheduler + Phase-5 uncertainty tools additionally require
// COGNITIVE_SCHEDULER_MODE != off; the Phase-6 activation tools stay registered
// (set_scheduler_mode must be reachable from `off` — the evidence gate inside
// the activation service does the real enforcement).
if (cognitiveControlMode() !== 'off') {
  tools.push(...(COGNITIVE_TOOL_DEFS as Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>)
    .filter(t => schedulerMode() !== 'off' || ![...SCHEDULER_TOOL_NAMES, ...UNCERTAINTY_TOOL_NAMES].includes(t.name)));
}

// ── Per-identity memory personality (ITER-2) ───────────────────────────────
// Registered only when PER_IDENTITY_PERSONALITY is on (default off). With the
// flag off the tool is indistinguishable from not existing: absent from
// ListTools, and the dispatch-time re-check throws `Unknown tool`.
const GetMyPersonalityInput = z.object({
  user_id: z.string().optional(),
});

if (perIdentityPersonalityEnabled()) {
  tools.push({
    name: 'get_my_personality',
    description: 'Returns the caller\'s resolved memory personality — profile, effective source weights, scoring, version, origin and the thinking mode in force right now (its mode, mission, assignment id and expiry; null when none is live — with COGNITIVE_TEAM_ALLOCATION=1 that is the newest mode assignment that has not expired). Pinned to the caller\'s own identity: untrusted callers cannot read another identity\'s configuration.',
    inputSchema: zodToJsonSchema(GetMyPersonalityInput) as Record<string, unknown>,
  });
}

// ── Focused consolidation + private Salience Trace (ITER-5, Phase 3) ───────
// Registered only when FOCUSED_IMAGINATION is on (default off). With the flag
// off both tools are absent from ListTools and the dispatch-time re-check
// throws `Unknown tool` — indistinguishable from not existing. This family is
// gated on its own flag alone (the contract makes FOCUSED_IMAGINATION the
// single switch); the service reads mission state directly, so the cognitive
// control plane does not have to be enabled for it to work.
if (focusedImaginationEnabled()) {
  tools.push(...FOCUSED_TOOL_DEFS);
  // ITER-6 (Phase 4): the imagination engine + its quality-diversity archive
  // share the same flag and the same dispatch-time re-check — one switch, four
  // tools, and with it off they are indistinguishable from not existing.
  tools.push(...IMAGINATION_TOOL_DEFS);
  // ITER-7 (Phase 5): the cycle orchestrator, the Creative Baton read, the
  // controller adapter and the outcome feedback share `FOCUSED_IMAGINATION`;
  // `promote_creative_baton` is registered only when CREATIVE_BATON_PROMOTION
  // is ALSO on, and the dispatch re-checks both — with either flag off the
  // promotion surface (like the rest of the family) is `Unknown tool`.
  tools.push(
    ...CREATIVE_BATON_TOOL_DEFS.filter(
      (tool) => !tool.requires_promotion_flag || creativeBatonPromotionEnabled(),
    ),
  );
  // ITER-9 (Phase 7): the observability pair shares the family flag — the
  // metrics read and the experiment-observation write (itself trusted-gated at
  // dispatch). With the flag off both are `Unknown tool`.
  tools.push(...IMAGINATION_OBSERVABILITY_TOOL_DEFS);
}

// ── The cognitive team: modes, inheritance, allocation, first pass (ITER-8) ──
// Registered only when COGNITIVE_TEAM_ALLOCATION is on (default off), on its
// own flag: the family is the team layer (mode assignments, bounded
// inheritance, portfolio allocation, an independent first pass and synthesis),
// which is why it is not folded into FOCUSED_IMAGINATION — a deployment may run
// the single-agent imagination surface without ever assembling a team. With the
// flag off the six tools are absent from ListTools and the dispatch-time
// re-check throws `Unknown tool` — indistinguishable from not existing.
if (cognitiveTeamAllocationEnabled()) {
  tools.push(...COGNITIVE_TEAM_TOOL_DEFS);
}

/** Names of the tools registered for the current flag/feature state. */
export function registeredToolNames(): string[] {
  return tools.map(t => t.name);
}

// ── Read-only read-tools handlers (Orchestration — F2.3) ───────────
// The get_anomaly_report / get_error_report / get_memory_diagnostics /
// get_daily_reflection / get_unresolved_threads handler bodies moved to
// services/orchestration/read-tools-service.ts; the dispatch table delegates
// to the service functions directly. These re-exports keep the pre-move
// module surface intact for existing importers and the caller-pinning source
// guard (the handlers pin the caller inside the service before reading).
export {
  getAnomalyReport as handleGetAnomalyReport,
  getErrorReport as handleGetErrorReport,
  getMemoryDiagnostics as handleGetMemoryDiagnostics,
  getDailyReflection as handleGetDailyReflection,
  getUnresolvedThreads as handleGetUnresolvedThreads,
};

// ── State / motivation / self-model handlers (Orchestration — F2.13) ──
// The get_memory_decay_stats / get_quarantined_memories / get_salience_state /
// get_attention_report / get_drive_state / get_source_trust /
// get_action_policy / get_identity_kernel handler bodies moved to
// services/orchestration/mcp-state-tools-service.ts; the dispatch table
// delegates to the service functions directly. These re-exports keep the
// pre-move module surface intact for existing importers and the caller-pinning
// source guard (the handlers pin the caller inside the service before reading).
export {
  handleGetMemoryDecayStats,
  handleGetQuarantinedMemories,
  handleGetSalienceState,
  handleGetAttentionReport,
  handleGetDriveState,
  handleGetSourceTrust,
  handleGetActionPolicy,
  handleGetIdentityKernel,
};

// ── Reflection / affect handlers (Orchestration — F2.17) ──────────
// The get_emotional_context / get_affect_state / record_feeling /
// get_philosophical_insights / resolve_thread / get_reflection_arc handler
// bodies moved to services/orchestration/mcp-reflection-tools-service.ts; the
// dispatch table delegates to the service functions directly. These re-exports
// keep the pre-move module surface intact for existing importers and the
// caller-pinning source guard (the handlers pin the caller inside the service
// before reading).
export {
  handleGetEmotionalContext,
  handleGetAffectState,
  handleRecordFeeling,
  handleGetPhilosophicalInsights,
  handleResolveThread,
  handleGetReflectionArc,
};

// ── Diagnostics & config handlers (Orchestration — F2.18) ─────────
// The get_background_status / get_health / get_heartbeat_status /
// get_memory_scope / set_memory_scope / get_llm_config / configure_llm
// handler bodies and the SetMemoryScopeInput / ConfigureLLMInput zod schemas
// moved to services/orchestration/mcp-diagnostics-tools-service.ts; the
// dispatch table and tool registrations reference the service bindings
// directly. These re-exports keep the pre-move module surface intact for
// existing importers.
export {
  handleGetBackgroundStatus,
  handleGetHealth,
  handleGetHeartbeatStatus,
  handleGetMemoryScope,
  handleSetMemoryScope,
  handleGetLLMConfig,
  handleConfigureLLM,
  SetMemoryScopeInput,
  ConfigureLLMInput,
};

// ── Katra skill library / distillation / feedback handlers (F2.19) ──
// The search_katra_skills / load_katra_skill / list_katra_skills /
// request_skill / get_skill_feedback / get_skill_activation_context /
// run_operational_distillation / list_skill_candidates /
// record_skill_outcome / list_skill_feedback / refine_skill handler bodies
// moved to services/orchestration/mcp-skill-tools-service.ts; the dispatch
// table delegates to the service functions directly. These re-exports keep
// the pre-move module surface intact for existing importers and the
// caller-pinning source guard (run_operational_distillation pins the caller
// inside the service before reading).
export {
  handleSearchKatraSkills,
  handleLoadKatraSkill,
  handleListKatraSkills,
  handleRequestSkill,
  handleGetSkillFeedback,
  handleGetSkillActivationContext,
  handleRunOperationalDistillation,
  handleListSkillCandidates,
  handleRecordSkillOutcome,
  handleListSkillFeedback,
  handleRefineSkill,
};

// ── History / temporal-context / goal / graph / working-memory handlers
// (Orchestration — F2.20) ───────────────────────────────────────────
// The get_conversation_history / get_temporal_context / decompose_goal /
// explore_graph / working_memory handler bodies and their five zod input
// schemas moved to services/orchestration/mcp-history-graph-tools-service.ts;
// the dispatch table and tool registrations reference the service bindings
// directly. These re-exports keep the pre-move module surface intact for
// existing importers and the caller-pinning source guard (the handlers pin
// the caller inside the service before reading).
export {
  handleGetHistory,
  handleTemporalContext,
  handleDecomposeGoal,
  handleExploreGraph,
  handleWorkingMemory,
  GetHistoryInput,
  TemporalContextInput,
  DecomposeGoalInput,
  ExploreGraphInput,
  WorkingMemoryInput,
};

// ── Identity / mind-wander handlers (Orchestration — F2.21) ───────
// The get_my_identity / get_mind_wander handler bodies moved to
// services/orchestration/mcp-identity-tools-service.ts; the dispatch table
// delegates to the service functions directly. These re-exports keep the
// pre-move module surface intact for existing importers and the
// caller-pinning source guard (the handlers pin the caller via
// resolveUserId(input.user_id) inside the service before reading).
export {
  handleGetMyIdentity,
  handleGetMindWander,
};

/**
 * get_my_personality — the caller's own resolved memory personality (ITER-2).
 * Caller-pinned: user_id is resolved through resolveUserId(), so an untrusted
 * caller always reads its own record even when it passes another identity's
 * user_id. `active_mode` reports the NEWEST live thinking mode the identity
 * holds (ITER-8, `COGNITIVE_TEAM_ALLOCATION`), and is read WITHOUT touching the
 * mode collections at all while that flag is off — the flag-off contract is that
 * nothing touches them.
 */
export async function handleGetMyPersonality(args: unknown): Promise<TextContent[]> {
  // Dispatch-time re-check: with the flag off this is a plain unknown tool.
  if (!perIdentityPersonalityEnabled()) throw new Error('Unknown tool: get_my_personality');

  const input = GetMyPersonalityInput.parse(args);
  if (!is_database_connected()) return VAULT_DISCONNECTED;

  const userId = resolveUserId(input.user_id);
  const db = get_database();
  const resolved = await resolvePersonalityConfig(db, userId);
  // ITER-11 (§6.2) TELEMETRY: the MCP surface is the other consumer of the
  // legacy key. A call that named no identity, or one served by the legacy
  // global record, is counted (bounded, TTL'd) — never a failure.
  if (perIdentityPersonalityEnabled()) {
    if (!input.user_id) {
      await notePersonalityDeprecation(db, { userId, kind: 'no_user_id_path' });
    }
    if (resolved.origin === 'legacy') {
      await notePersonalityDeprecation(db, { userId, kind: 'legacy_read' });
    }
  }
  const effective = effectivePersonalityConfig(resolved);
  const activeMode = await readNewestLiveMode(db, userId);
  return [{
    type: 'text',
    text: JSON.stringify({
      user_id: resolved.user_id,
      profile: resolved.profile,
      source_weights: effective.source_weights,
      scoring: effective.scoring,
      max_context_tokens: effective.max_context_tokens,
      max_context_tokens_source: resolved.max_context_tokens === null ? 'profile-default' : 'record',
      version: resolved.version,
      origin: resolved.origin,
      updated_at: resolved.updated_at,
      active_mode: activeMode?.mode ?? null,
      active_mode_mission_id: activeMode?.mission_id ?? null,
      active_mode_expires_at: activeMode?.expires_at ?? null,
      active_mode_assignment_id: activeMode?.assignment_id ?? null,
      active_mode_note: activeMode
        ? 'A thinking mode is in force for this identity on the mission named here; it expires on its own and the mission-scoped get_active_mode records the transition.'
        : 'No thinking mode is in force for this identity.',
    }, null, 2),
  }];
}

/**
 * The newest LIVE thinking-mode assignment for one identity, read-only: the
 * mission-scoped `get_active_mode` is what records a read-computed expiry, so
 * this summary never writes. With `COGNITIVE_TEAM_ALLOCATION` off nothing is
 * read at all.
 */
async function readNewestLiveMode(
  db: ReturnType<typeof get_database>,
  userId: string,
): Promise<{ mode: string; mission_id: string; expires_at: string; assignment_id: string } | null> {
  if (!cognitiveTeamAllocationEnabled()) return null;
  const nowMs = Date.now();
  const rows = (await db
    .collection(COGNITIVE_TEAM_COLLECTIONS.modeAssignments)
    .find({ user_id: userId, status: 'active' }, { projection: { _id: 0 } })
    .sort({ started_at: -1, assignment_id: 1 })
    .limit(10)
    .toArray()) as unknown as Array<Record<string, unknown>>;
  for (const row of rows) {
    const expiresAt = String(row.expires_at ?? '');
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    const assignment = verifyAssignment(row);
    if (!assignment.ok) continue;
    return {
      mode: String(row.mode),
      mission_id: String(row.mission_id),
      expires_at: expiresAt,
      assignment_id: String(row.assignment_id),
    };
  }
  return null;
}

export async function handleGetAgentBeliefs(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    entity_name: z.string(),
    user_id: z.string().optional(),
  }).parse(args);

  // ITER-4: beliefs are identity-scoped, so the reader is caller-pinned — an
  // untrusted caller reads its OWN beliefs about the entity even when it passes
  // another identity's user_id (trusted callers may name another identity).
  const userId = resolveUserId(input.user_id);
  const service = SelfModelService.get_instance();
  const beliefs = await service.getAgentBeliefs(userId, input.entity_name);

  const lines: string[] = [
    `## Agent Beliefs — ${input.entity_name}`,
    '',
  ];

  if (beliefs.length === 0) {
    lines.push('*No beliefs recorded for this entity.*');
  } else {
    lines.push('| Proposition | Confidence | Source | Last Updated |');
    lines.push('|-------------|------------|--------|--------------|');
    for (const b of beliefs) {
      lines.push(`| ${b.proposition} | ${(b.confidence * 100).toFixed(0)}% | ${b.source} | ${b.last_updated.toISOString()} |`);
    }
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleGetProceduralTemplates(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    user_id: z.string().optional(),
  }).parse(args);

  // ITER-4: procedural patterns are persisted per identity, so the reader is
  // caller-pinned exactly like every other identity-scoped read.
  const userId = resolveUserId(input.user_id);
  const service = SelfModelService.get_instance();
  const templates = await service.getProceduralTemplates(userId);

  const lines: string[] = [
    '## Procedural Templates',
    '',
  ];

  if (templates.length === 0) {
    lines.push('*No procedural templates cached yet (threshold: 5 occurrences).*');
  } else {
    lines.push('| Tool Name | Input Shape | Frequency | Avg Success |');
    lines.push('|-----------|-------------|-----------|-------------|');
    for (const t of templates) {
      lines.push(`| ${t.toolName} | ${t.inputShape} | ${t.frequency} | ${(t.avgSuccess * 100).toFixed(0)}% |`);
    }
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Tool handlers ──────────────────────────────────────────────────

// ── Memory search (Memory Access service — F2.1) ───────────────────
// The search_memories / vector_search handler bodies, query helpers and
// input schemas moved to services/memory/memory-search-service.ts; the
// dispatch table delegates to the service functions directly. These
// re-exports keep the pre-move module surface intact for existing
// importers and the caller-pinning source guard (the handlers pin the
// caller inside the service before building their scope filter).
export {
  searchMemories as handleSearchMemories,
  vectorSearch as handleVectorSearch,
  buildSemanticVectorFilter,
  buildScopedTextQueries,
  SearchMemoriesInput,
  VectorSearchInput,
};

// ── Temporal handlers ──────────────────────────────────────────────

async function handleTemporalRecall(args: unknown): Promise<TextContent[]> {
  const input = TemporalRecallInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const db = get_database();
  const from = input.from ? new Date(input.from) : new Date(Date.now() - 24 * 60 * 60 * 1000);
  const to = input.to ? new Date(input.to) : new Date();

  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const match: any = { ...scopeFilter, timestamp: { $gte: from, $lte: to } };
  if (input.event_type) match.event_type = input.event_type;
  if (input.role) match['content.role'] = input.role;

  const results = await db.collection('episodic_events').find(match).sort({ timestamp: -1 }).limit(input.limit).toArray();

  const lines = [`## Temporal Recall: ${from.toISOString()} → ${to.toISOString()}`, `*${results.length} events*\n`];
  if (results.length === 0) lines.push('*No events found.*');
  else results.forEach((e: any) => {
    lines.push(`- **[${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}]** (${e.event_type || '?'}) ${typeof e.content === 'string' ? e.content : e.content?.message || JSON.stringify(e.content).substring(0, 200)}`);
  });

  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleTemporalSearch(args: unknown): Promise<TextContent[]> {
  const input = TemporalSearchInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (query.length === 0) {
    return [{ type: 'text', text: '⚠️ Search query cannot be empty.' }];
  }

  const db = get_database();
  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  let results: unknown[] = [];

  try {
    // Compose scope and $text under $and so a hybrid-scope $or is never
    // overwritten (and is not combined with $text at the top level).
    results = await db.collection('episodic_events')
      .find({ $and: [scopeFilter, { $text: { $search: query } }] })
      .sort({ score: { $meta: 'textScore' } })
      .limit(input.limit)
      .toArray();
  } catch (error: any) {
    // Only swallow errors caused by an unavailable text index; propagate real
    // database errors instead of masking them with a regex fallback.
    const message = error instanceof Error ? error.message : String(error);
    const textIndexUnavailable =
      error?.code === 27 ||
      /text index|\$text|index.*not found|unable to find text index/i.test(message);
    if (!textIndexUnavailable) {
      throw error;
    }
  }

  if (results.length === 0) {
    const escapedTerms = query
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 20)
      .map(escape_regex);
    if (escapedTerms.length === 0) {
      return [{ type: 'text', text: '⚠️ Search query cannot be empty.' }];
    }
    const regex = new RegExp(escapedTerms.join('|'), 'i'); // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp -- terms are escaped via escape_regex() and capped at 20; empty query rejected above
    // $and keeps the scope predicate intact in hybrid mode (scope may be $or).
    results = await db.collection('episodic_events')
      .find({ $and: [scopeFilter, { $or: [{ 'content.message': regex }, { event_type: regex }] }] })
      .sort({ timestamp: -1 })
      .limit(input.limit)
      .toArray();
  }

  const lines = [`## Temporal Search: "${query}"`, `*${results.length} results*\n`];
  if (results.length === 0) lines.push('*No matches.*');
  else (results as any[]).forEach(e => {
    lines.push(`- **[${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}]** (${e.event_type || '?'}) ${typeof e.content === 'string' ? e.content : e.content?.message || JSON.stringify(e.content).substring(0, 200)}`);
  });

  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleTimeBlockSummaries(args: unknown): Promise<TextContent[]> {
  const input = TimeBlockSummariesInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const from = input.from ? new Date(input.from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const to = input.to ? new Date(input.to) : new Date();

  const { timeBlockSummarizer } = await import('./services/processing/time-block-summarizer.js');
  const summaries = await timeBlockSummarizer.getTimeBlockSummaries(resolveUserId(input.user_id), from, to, {
    block_type: input.block_type, limit: input.limit,
  });

  const lines = [`## Time-Block Summaries`, `*${summaries.length} summaries*\n`];
  if (summaries.length === 0) lines.push('*No summaries. Use `summarize_time_blocks` to generate.*');
  else summaries.forEach((s: any) => {
    lines.push(`### ${s.block_type} ${new Date(s.block_start).toLocaleDateString()}`);
    lines.push(`**${s.event_count} events** | Generated: ${new Date(s.generated_at).toISOString()}`);
    if (s.top_topics?.length) lines.push(`*Topics: ${s.top_topics.join(', ')}*`);
    lines.push(s.summary.substring(0, 500), '');
  });

  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleSummarizeTimeBlocks(args: unknown): Promise<TextContent[]> {
  const input = SummarizeTimeBlocksInput.parse(args);
  if (!llmService.isServiceAvailable()) return [{ type: 'text', text: '❌ No LLM provider available.' }];
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const { timeBlockSummarizer } = await import('./services/processing/time-block-summarizer.js');
  const result = await timeBlockSummarizer.summarizeTimeBlocks({
    user_id: resolveUserId(input.user_id),
    block_type: input.block_type,
    lookback_days: input.lookback_days,
    max_blocks: input.max_blocks,
    dry_run: input.dry_run,
  });

  const lines = [
    input.dry_run ? `## ⏱️ Dry Run` : `## ✅ Summaries Generated`,
    '',
    `- **Blocks processed:** ${result.blocks_processed}`,
    `- **Summaries generated:** ${result.summaries_generated}`,
    `- **Block type:** ${input.block_type}`,
    `- **Lookback:** ${input.lookback_days} days`,
    '',
    input.dry_run ? '*Run with `dry_run: false` to store.*' : '*Use `get_time_block_summaries` to read.*',
  ];

  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleDetectPatterns(args: unknown): Promise<TextContent[]> {
  const input = DetectPatternsInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const { temporalPatternDetector } = await import('./services/infrastructure/temporal-pattern-detector.js');
  const userId = resolveUserId(input.user_id);
  const patterns = await temporalPatternDetector.detectPatterns({
    user_id: userId,
    lookback_weeks: input.lookback_weeks,
    min_confidence: input.min_confidence,
    dormant_threshold_days: input.dormant_threshold_days,
  });
  const summary = temporalPatternDetector.summarizePatterns(patterns);

  const lines = [`## Temporal Patterns — ${userId}`, `*${input.lookback_weeks} weeks*\n`];

  lines.push(`### 🔄 Recurring (${patterns.recurring_topics?.length || 0})`);
  if (patterns.recurring_topics?.length) {
    patterns.recurring_topics.slice(0, 10).forEach((t: any) =>
      lines.push(`- **${t.topic}** — ${t.day_of_week}s, ${t.occurrences}/${t.total_weeks} weeks`));
  } else lines.push('*None*');

  lines.push('', `### ⏰ Rhythm`);
  lines.push(`- Most active: ${patterns.session_rhythm?.most_active_days?.slice(0, 3).map((d: any) => d.day).join(', ') || 'unknown'}`);

  lines.push('', `### 🔙 Regressions (${patterns.topic_regressions?.length || 0})`);
  if (patterns.topic_regressions?.length) {
    patterns.topic_regressions.slice(0, 5).forEach((r: any) =>
      lines.push(`- ${r.current_topic} → ${r.similar_past_topic} (${r.days_ago}d ago)`));
  } else lines.push('*None*');

  lines.push('', `### 😴 Dormant (${patterns.dormant_topics?.length || 0})`);
  if (patterns.dormant_topics?.length) {
    patterns.dormant_topics.slice(0, 10).forEach((d: any) =>
      lines.push(`- **${d.topic}** — last ${d.days_since}d ago, ${d.total_discussions} discussions`));
  } else lines.push('*None*');

  lines.push('', '---', `**Summary:** ${summary}`);
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Journal handlers ───────────────────────────────────────────────

async function handleGetJournal(args: unknown): Promise<TextContent[]> {
  const input = GetJournalInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const db = get_database();
  const journalUserId = resolveUserId(input.user_id);
  const scopeFilter = await buildScopeFilter(journalUserId);
  const lines: string[] = [`## Journal — ${journalUserId}`, `*source: ${input.source} | limit: ${input.limit}*\n`];

  if (input.source === 'all' || input.source === 'manual') {
    const manual = await db.collection('agent_journal_manual')
      .find(scopeFilter).sort({ timestamp: -1 }).limit(input.limit).toArray();
    if (manual.length > 0) {
      lines.push(`### 📝 Manual (${manual.length})`);
      manual.forEach((e: any) => lines.push(`- [${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.text || e.entry || '(empty)'}`));
      lines.push('');
    }
  }

  if (input.source === 'all' || input.source === 'auto') {
    const auto = await db.collection('agent_journal_auto')
      .find(scopeFilter).sort({ timestamp: -1 }).limit(input.limit).toArray();
    if (auto.length > 0) {
      lines.push(`### 🤖 Auto (${auto.length})`);
      auto.forEach((e: any) => lines.push(`- [${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.entry || '(empty)'}`));
      lines.push('');
    }
  }

  if (lines.length === 3) lines.push('*No journal entries found.*');
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleStoreJournal(args: unknown): Promise<TextContent[]> {
  // Log raw args to catch transport-level truncation issues
  const rawEntry = (args as any)?.entry;
  if (rawEntry === undefined || rawEntry === null) {
    console.error('❌ store_journal: entry field missing — possible MCP transport truncation');
    console.error('   raw args keys:', Object.keys(args as any || {}).join(', '));
  }
  const input = StoreJournalInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const db = get_database();
  const collection = input.source === 'manual' ? 'agent_journal_manual' : 'agent_journal_auto';

  // F2: journals are a PERSONAL kind — forced private. A requested shared_id
  // is ignored; journal docs never carry shared_id.
  const scope = resolveWriteScope({ caller: getCaller(), kind: 'journal', requested: input });

  // `timestamp` and `created_at` are BOTH written on purpose. The heartbeat
  // writer (scripts/python/adaptive_heartbeat.py) has always written
  // `created_at`; this writer used to write only `timestamp`, so every reader
  // that sorted or filtered on `created_at` silently skipped MCP-written rows.
  const now = new Date();
  const doc: Record<string, unknown> = {
    user_id: scope.user_id,
    text: input.entry,
    entry: input.entry,
    source: input.source,
    tags: input.tags || [],
    timestamp: now,
    created_at: now,
  };

  // NOTE: scope.shared_id is always null for personal kinds — no shared_id
  // is ever written to journal docs, even when the caller requests one.

  const result = await db.collection(collection).insertOne(doc);

  return [{
    type: 'text',
    text: `✅ Journal entry stored.\n\n**ID:** \`${result.insertedId}\`\n**Source:** ${input.source}\n**Entry:** ${input.entry.substring(0, 200)}`,
  }];
}

// ── Mission handlers ───────────────────────────────────────────────

async function handleListMissions(args: unknown): Promise<TextContent[]> {
  const input = ListMissionsInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const pms = getProspectiveMemoryService();
  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  // pms.listMissions uses user_id internally; for scope we need to query directly
  const db = get_database();
  const missions = await db.collection('memory_missions')
    .find(scopeFilter)
    .sort({ created_at: -1 })
    .limit(input.limit)
    .toArray();

  const lines = [`## Missions — ${resolveUserId(input.user_id)}`, `*${missions.length} missions*\n`];
  if (missions.length === 0) lines.push('*No missions.*');
  else missions.forEach((m: any) => {
    const emoji = m.status === 'ACTIVE' ? '🔄' : m.status === 'COMPLETED' ? '✅' : m.status === 'PAUSED' ? '⏸️' : '📝';
    const done = m.task_tree?.filter((t: any) => t.status === 'COMPLETED').length || 0;
    const total = m.task_tree?.length || 0;
    const displayTitle = typeof m.title === 'string' ? m.title 
      : (typeof m.meta_goal === 'string' ? m.meta_goal 
      : (m.meta_goal?.goal || m.meta_goal?.title || 'Untitled'));
    const missionId = typeof m.id === 'string' ? m.id : (m._id ? String(m._id) : '');
    lines.push(
      `- ${emoji} **${displayTitle}** (${done}/${total}) — ${m.status}` +
        (missionId ? ` · \`${missionId}\`` : ''),
    );
  });

  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleGetMission(args: unknown): Promise<TextContent[]> {
  const input = GetMissionInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const db = get_database();
  const mission = await db.collection('memory_missions')
    .findOne({ ...scopeFilter, id: input.mission_id });

  if (!mission) return [{ type: 'text', text: `❌ Mission not found: \`${input.mission_id}\`` }];

  const m: any = mission;

  const done = m.tasks?.filter((t: any) => t.status === 'completed').length || 0;
  const total = m.tasks?.length || 0;

  const lines = [
    `## Mission: ${m.title || m.goal}`,
    `| ID | \`${m.id}\` |`,
    `| Status | ${m.status} |`,
    `| Progress | ${done}/${total} tasks |`,
    '',
  ];

  if (m.tasks?.length) {
    lines.push('### Tasks');
    m.tasks.forEach((t: any) => {
      const emoji = t.status === 'completed' ? '✅' : t.status === 'in_progress' ? '🔄' : '⬜';
      lines.push(`- ${emoji} ${t.title || t.id} (${t.status})`);
    });
    lines.push('');
  }

  if (m.self_journal?.length) {
    lines.push('### Self-Journal');
    m.self_journal.slice(-10).forEach((e: any) => {
      lines.push(`- [${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.text || e}`);
    });
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleCreateMission(args: unknown): Promise<TextContent[]> {
  const input = CreateMissionInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const pms = getProspectiveMemoryService();
  const goalText = input.title || input.goal;
  const mission = await pms.createMission(resolveUserId(input.user_id), goalText);

  // Apply shared_id if in shared/hybrid mode
  const sharedId = await resolveSharedId(input.shared_id);
  if (sharedId && mission._id) {
    const db = get_database();
    await db.collection('memory_missions').updateOne(
      { _id: mission._id } as any,
      { $set: { shared_id: sharedId } }
    );
  }

  if (input.tasks?.length && mission.task_tree) {
    for (const title of input.tasks) {
      mission.task_tree.push({
        id: `t${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        description: title,
        status: 'PENDING' as const,
      });
    }
    // Update the task_tree directly — updateMissionStatus only handles status changes
    const db = get_database();
    await db.collection('memory_missions').updateOne(
      { _id: mission._id } as any,
      { $set: { task_tree: mission.task_tree, updated_at: new Date() } }
    );
  }

  return [{
    type: 'text',
    text: `✅ Mission created.\n\n**ID:** \`${mission._id}\`\n**Title:** ${mission.meta_goal}\n${input.tasks ? `**Tasks:** ${input.tasks.length} added` : ''}`,
  }];
}

async function handleUpdateMissionTask(args: unknown): Promise<TextContent[]> {
  const input = UpdateMissionTaskInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const db = get_database();
  const mission = await db.collection('memory_missions')
    .findOne({ ...scopeFilter, id: input.mission_id });

  if (!mission) return [{ type: 'text', text: `❌ Mission not found.` }];
  const m: any = mission;
  if (!m.tasks) return [{ type: 'text', text: `❌ No tasks.` }];

  const task = m.tasks.find((t: any) => t.id === input.task_id);
  if (!task) return [{ type: 'text', text: `❌ Task not found.` }];

  task.status = input.status;
  task.updated_at = new Date();
  await db.collection('memory_missions').updateOne(
    { id: m.id },
    { $set: { tasks: m.tasks } }
  );

  return [{
    type: 'text',
    text: `✅ Task updated.\n\n**Mission:** ${m.title || m.goal}\n**Task:** ${task.title || input.task_id}\n**Status:** ${input.status}`,
  }];
}

export async function handleGetAutoJournal(args: unknown): Promise<TextContent[]> {
  const input = GetAutoJournalInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const db = get_database();

  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  // NO `source` filter. Everything in `agent_journal_auto` is auto-generated —
  // the collection name IS the scope. Filtering source:'auto' hid every row
  // store_journal writes here, because that tool writes source:'system'
  // (StoreJournalInput allows only 'manual'|'system', and non-manual lands in
  // this collection). Only the Python heartbeat sets source:'auto', so the
  // tool used to return heartbeat injections and nothing else.
  const filter: Record<string, unknown> = { ...scopeFilter };
  if (input.since) {
    // `created_at` is the field the heartbeat writer has always used and
    // store_journal now writes too; `timestamp` covers rows written before
    // that fix, which have no created_at.
    const since = new Date(input.since);
    filter.$or = [{ created_at: { $gte: since } }, { timestamp: { $gte: since } }];
  }

  const entries = await db.collection('agent_journal_auto')
    .find(filter)
    .sort({ created_at: -1, timestamp: -1 })
    .limit(input.limit)
    .toArray();

  const lines: string[] = [`## Auto Journal (${entries.length})`, ''];
  if (entries.length === 0) lines.push('*No auto-generated journal entries found.*');
  else entries.forEach((e: any) => {
    const ts = e.created_at || e.timestamp;
    lines.push(`### ${ts ? new Date(ts).toISOString() : '?'}`);
    lines.push(e.entry || e.text || e.content || JSON.stringify(e));
    if (e.tags?.length) lines.push(`*Tags: ${e.tags.join(', ')}*`);
    lines.push('');
  });
  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleGetTransactionLog(args: unknown): Promise<TextContent[]> {
  const input = GetTransactionLogInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const db = get_database();

  // Pin to the caller: transaction logs of other identities are never visible.
  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const filter: Record<string, unknown> = { ...scopeFilter };
  if (input.action) filter.action = input.action;
  if (input.since) filter.timestamp = { $gte: new Date(input.since) };

  const logs = await db.collection('agent_transaction_log')
    .find(filter)
    .sort({ timestamp: -1 })
    .limit(input.limit)
    .toArray();

  const lines: string[] = [`## Transaction Log (${logs.length})`, ''];
  if (logs.length === 0) lines.push('*No transactions found.*');
  else logs.forEach((l: any) => {
    const ts = l.timestamp ? new Date(l.timestamp).toISOString() : '?';
    lines.push(`- [${ts}] **${l.action || l.type || '?'}** — ${l.description || l.summary || JSON.stringify(l).slice(0, 120)}`);
  });
  return [{ type: 'text', text: lines.join('\n') }];
}

async function handleListAssets(args: unknown): Promise<TextContent[]> {
  const input = ListAssetsInput.parse(args);

  try {
    const { s3_asset_service } = await import('./services/infrastructure/s3-asset-service.js');
    const result = await s3_asset_service.list_assets({
      limit: input.limit,
      user_id: resolveUserId(input.user_id),
    });

    let assets = result.assets || [];
    if (input.content_type) {
      assets = assets.filter((a: any) => a.content_type?.startsWith(input.content_type!));
    }

    const lines: string[] = [
      `## Assets (${assets.length})`,
      '',
    ];
    if (assets.length === 0) lines.push('*No assets found.*');
    else assets.forEach((a: any) => {
      const size = a.size_bytes ? `${(a.size_bytes / 1024).toFixed(1)} KB` : '?';
      const name = a.filename || a.original_name || a.name || a._id?.toString() || 'unknown';
      lines.push(`- **${name}** — ${a.content_type || '?'} (${size})`);
      if (a.uploaded_at || a.created_at) {
        lines.push(`  Uploaded: ${new Date(a.uploaded_at || a.created_at).toISOString()}`);
      }
    });
    return [{ type: 'text', text: lines.join('\n') }];
  } catch (e: any) {
    return [{ type: 'text', text: `⚠️ Asset listing failed: ${e.message}` }];
  }
}

export async function handleSearchByFeeling(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    state: z.union([z.array(z.number()), z.record(z.string(), z.number())]).optional(),
    k: z.number().int().min(1).max(25).optional().default(5),
    min_resonance: z.number().min(0).max(1).optional(),
    include_interference: z.boolean().optional().default(false),
    include_content: z.boolean().optional().default(true),
    context: z.string().max(64).optional(),
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);

  if (!agmtAffectConfig().enabled) {
    return [{ type: 'text', text:
      '⚠️ **search_by_feeling is off.** It needs `KATRA_AFFECT_ENABLED=1` (the engine) and the AGMT ' +
      'affect lane running (`AGMT_AFFECT=1` on the wave store). Nothing was searched.' }];
  }

  // The query: the caller's current state unless one is given. This is the point of the tool — an
  // agent asks "what did I know when I felt like this?" without having to describe the feeling.
  let queryState: Record<string, unknown>;
  let queryLabel: string;
  if (input.state) {
    queryState = { bands: input.state as any };
    queryLabel = 'the supplied state';
  } else {
    const snapshot = await affectEngine.getState(userId, input.context);
    if (!snapshot.enabled) {
      return [{ type: 'text', text:
        `⚠️ No affect state for \`${userId}\` — the engine is not enabled for this identity, so there ` +
        'is no feeling to search by. Pass an explicit `state` if you want to query anyway.' }];
    }
    queryState = affectEngine.signatureFor(snapshot);
    queryLabel = `your current state (${snapshot.felt}, valence ${snapshot.valence >= 0 ? '+' : ''}${snapshot.valence}, arousal ${snapshot.arousal})`;
  }

  const found = await affectSearch(queryState, {
    k: input.k, identity: userId,
    minResonance: input.min_resonance,
    includeInterference: input.include_interference,
  });
  if (!found.ok) {
    return [{ type: 'text', text:
      `⚠️ **The wave store answered with a failure:** \`${found.code}\`. ` +
      'Nothing was retrieved; the memory store itself is unaffected.' }];
  }
  if (found.hits.length === 0) {
    return [{ type: 'text', text:
      `## Nothing resonates\n\nSearched by **${queryLabel}** against ${found.scored} pinned memories ` +
      `at a floor of ${found.floor ?? 0.9}.\n\nNo pinned memory sits close enough in feeling. That is a ` +
      'real answer: either nothing similar has been stored yet, or the similarity lives below the floor ' +
      '(pass `min_resonance: 0` to rank without one).' }];
  }

  const db = get_database();
  const lines: string[] = [
    `## Memories that resonate with ${queryLabel}`,
    '',
    `_${found.admitted} of ${found.scored} pinned memories cleared the floor in ${found.seconds}s. ` +
    'Ranked by resonance — a state-space match, not a topic match._',
    '',
  ];
  for (const hit of found.hits) {
    lines.push(`### ${hit.resonance.toFixed(3)} — \`${hit.external_id}\``);
    const pinned = hit.state || ({} as any);
    lines.push(`*Pinned under:* valence ${Number(pinned.valence ?? 0) >= 0 ? '+' : ''}` +
      `${Number(pinned.valence ?? 0).toFixed(2)}, arousal ${Number(pinned.arousal ?? 0).toFixed(2)} ` +
      `| ${new Date((hit.at || 0) * 1000).toISOString().slice(0, 19).replace('T', ' ')}`);
    if (input.include_content && db) {
      const snippet = await memorySnippet(db, hit.external_id);
      if (snippet) lines.push('', snippet);
    }
    lines.push('');
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

/** Resolve a pin's external id back to the memory it was written under, and quote a snippet. */
async function memorySnippet(db: any, externalId: string): Promise<string | null> {
  try {
    if (externalId.startsWith('katra:fact:')) {
      const { ObjectId } = await import('mongodb');
      const raw = externalId.slice('katra:fact:'.length);
      const fact = await db.collection('semantic_facts').findOne({ _id: new ObjectId(raw) });
      if (!fact) return null;
      return `> ${String(fact.content || '').slice(0, 240).replace(/\n/g, ' ')}`;
    }
    const eventId = externalId.startsWith('katra:') ? externalId.slice('katra:'.length) : externalId;
    const event = await db.collection('episodic_events').findOne({ id: eventId });
    if (!event) return null;
    const content = typeof event.content === 'string'
      ? event.content
      : String(event.content?.message || JSON.stringify(event.content || ''));
    return `> ${content.slice(0, 240).replace(/\n/g, ' ')}`;
  } catch {
    return null;                      // a missing memory is a gap, never a failed search
  }
}

async function handleTriggerReflection(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    period_type: z.enum(['daily', 'weekly', 'monthly']),
    user_id: z.string().optional(),
  }).parse(args);
  
  const service = SleepConsolidationService.get_instance();
  
  // Fire-and-forget: consolidation calls the LLM and can take 30-90s.
  // Running synchronously causes MCP client timeout. Return immediately
  // and let the consolidation complete in the background.
  service.consolidate(input.period_type, resolveUserId(input.user_id))
    .then(result => {
      if (result.success) {
        console.log('\u2705 ' + input.period_type + ' reflection completed (async): ' + result.nodes_upserted + ' nodes, ' + result.edges_upserted + ' edges');
      } else {
        console.error('\u274c ' + input.period_type + ' reflection failed (async): ' + (result.error || 'unknown'));
      }
    })
    .catch(err => {
      console.error('\u274c ' + input.period_type + ' reflection crashed (async):', err);
    });

  const periodLabel = input.period_type.charAt(0).toUpperCase() + input.period_type.slice(1);
  return [{
    type: 'text',
    text: '\u23f3 ' + periodLabel + ' reflection started in background.\n\nConsolidation runs asynchronously \u2014 gathering events, calling the LLM for emotional distillation, and storing results. This typically takes 30\u201390 seconds.\n\nCheck `get_daily_reflection` in a minute for results.',
  }];
}

// ── Native Code Graph handlers ────────────────────────────────────

/**
 * Human-readable label for a resolved code-graph root that never discloses
 * host filesystem layout: relative to its configured allow-list root when
 * possible, otherwise just the final path segment.
 */
export function codeGraphRootLabel(root: string): string {
  const resolvedRoot = resolvePath(root);
  for (const allowed of getAllowedCodeGraphRoots()) {
    const rel = relative(resolvePath(allowed), resolvedRoot);
    if (rel === '') return '.';
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      return rel;
    }
  }
  return basename(resolvedRoot);
}

function requireTrustedCodeGraphCaller(): void {
  const caller = getCaller();
  // Operator-only: untrusted callers are rejected BEFORE any parsing or
  // scanning — error text is exactly 'operator only'.
  if (!caller.trusted) throw new Error('operator only');
}

export async function handleScanCodebase(args: unknown): Promise<TextContent[]> {
  requireTrustedCodeGraphCaller();
  const input = ScanCodebaseInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const db = get_database();
  const root = await resolveAllowedCodeGraphRoot(input.root);
  const rootLabel = codeGraphRootLabel(root);

  const files = await scanCodebase(root, { followSymlinks: input.followSymlinks });
  const prev = await new ManifestStore(db).loadManifest(root);
  const changes = classifyChanges(prev, files);

  const lines: string[] = [
    `## Codebase Scan: ${rootLabel}`,
    '',
    `**Total files:** ${changes.total}`,
    `**Added:** ${changes.added.length}`,
    `**Modified:** ${changes.modified.length}`,
    `**Deleted:** ${changes.deleted.length}`,
    `**Unchanged:** ${changes.unchanged.length}`,
  ];
  if (changes.added.length > 0) {
    lines.push('', '### Added', ...changes.added.slice(0, 200).map((p) => `- ${p}`));
    if (changes.added.length > 200) lines.push(`... and ${changes.added.length - 200} more`);
  }
  if (changes.deleted.length > 0) {
    lines.push('', '### Deleted', ...changes.deleted.slice(0, 200).map((p) => `- ${p}`));
    if (changes.deleted.length > 200) lines.push(`... and ${changes.deleted.length - 200} more`);
  }
  lines.push('', 'Preview only — no knowledge graph writes and no manifest updates were performed.');
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleSyncCodeGraph(args: unknown): Promise<TextContent[]> {
  requireTrustedCodeGraphCaller();
  const input = SyncCodeGraphInput.parse(args);
  try {
    if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
    const db = get_database();
    const root = await resolveAllowedCodeGraphRoot(input.root);
    const rootLabel = codeGraphRootLabel(root);

    const files = await scanCodebase(root);
    const store = new ManifestStore(db);
    const prev = await store.loadManifest(root);
    const changes = classifyChanges(prev, files);

    // Extract every added/modified file; one bad file must never abort the
    // whole sync — collect it in `failures` and keep going.
    const byPath = new Map(files.map((f) => [f.relPath, f]));
    const extractions = new Map<string, FileExtraction>();
    const failures: string[] = [];
    for (const relPath of [...changes.added, ...changes.modified].sort()) {
      const scanned = byPath.get(relPath);
      if (!scanned) {
        failures.push(relPath);
        continue;
      }
      try {
        const source = await readFile(scanned.absPath, 'utf8');
        extractions.set(relPath, await extractFile(root, relPath, source));
      } catch {
        failures.push(relPath);
      }
    }

    const syncEngine = new CodeGraphSync(db);
    const crossFile = await resolveCrossFileCalls(db, root, extractions);
    const result = await syncEngine.sync(root, changes, extractions);

    const state: Record<string, FileState> = {};
    for (const f of files) {
      state[f.relPath] = { mtimeMs: f.mtimeMs, size: f.size, hash: f.hash };
    }
    await store.saveManifest(root, state);
    await syncEngine.recordSync(result);

    const failed = [...new Set([...result.failed, ...failures])].sort();
    const lines: string[] = [
      `## Code Graph Sync: ${rootLabel}`,
      '',
      `**Scanned:** ${result.scanned}`,
      `**Added:** ${result.added} | **Modified:** ${result.modified} | **Deleted:** ${result.deleted} | **Unchanged:** ${result.unchanged}`,
      `**Files extracted:** ${result.extracted}`,
      `**Nodes upserted:** ${result.nodesUpserted} | **Edges upserted:** ${result.edgesUpserted}`,
      `**Nodes retracted:** ${result.nodesRetracted} | **Edges retracted:** ${result.edgesRetracted}`,
      `**Edges dropped:** ${result.edgesDropped}`,
      `**Cross-file calls:** ${crossFile.resolved} resolved | ${crossFile.skippedAmbiguous} ambiguous skipped | ${crossFile.danglingDropped} dangling dropped`,
      `**Failed:** ${failed.length}`,
    ];
    if (failed.length > 0) {
      lines.push(...failed.map((p) => `- ${p}`));
    }
    lines.push('', 'Manifest saved with the fresh scan state.');
    return [{ type: 'text', text: lines.join('\n') }];
  } catch (error) {
    return [{
      type: 'text',
      text: `❌ Code graph sync failed: ${error instanceof Error ? error.message : String(error)}`,
    }];
  }
}

export async function handleCodeGraphStatus(args: unknown): Promise<TextContent[]> {
  requireTrustedCodeGraphCaller();
  const input = CodeGraphStatusInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const root = await resolveAllowedCodeGraphRoot(input.root);
  const rootLabel = codeGraphRootLabel(root);
  const status = await new CodeGraphSync(get_database()).status(root);
  const lines = [
    `## Code Graph Status: ${rootLabel}`,
    `**Nodes:** ${status.nodeCount}`,
    `**Edges:** ${status.edgeCount}`,
    `**Last sync:** ${status.lastSyncAt ? new Date(status.lastSyncAt).toISOString() : 'never synced'}`,
  ];
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Katra Vault tools (F3) ───────────────────────────────────────
// Every handler runs inside the caller identity propagated by the transport
// (registerHandlers wraps each invocation in runWithCaller) and reads it via
// getCaller(). Handlers never accept a client-supplied user_id as
// authoritative: the vault store pins untrusted puts to the caller's own
// identity and scopes all reads/deletes/rotates to the caller (IDOR guard).
// Hard redaction: tool output carries no value, plaintext, or envelope;
// errors are static strings that never echo a submitted value. Store errors
// bubble to the dispatch wrapper → '❌ Error: <message>'.

const VAULT_REDACTED_VALUE = '<redacted>';
const VAULT_DISCONNECTED: TextContent[] = [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

function lazyVaultStore(): VaultStore {
  return createVaultStore();
}

export async function handleVaultPutSecret(args: unknown): Promise<TextContent[]> {
  const caller = getCaller();
  // Operator-only: untrusted callers are rejected before any parsing or
  // store interaction — error text is exactly 'operator only'.
  if (!caller.trusted) throw new Error('operator only');
  const input = VaultPutSecretInput.parse(args);
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyVaultStore().putSecret({
    caller,
    name: input.name,
    value: input.value,
    scope: input.scope,
    service: input.service === undefined ? null : input.service,
    kind: input.kind,
    aclReaders: input.aclReaders,
    ownerUserId: input.ownerUserId,
  });
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultListSecrets(args: unknown): Promise<TextContent[]> {
  VaultListSecretsInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const list = await lazyVaultStore().listSecrets(caller);
  return [{ type: 'text', text: JSON.stringify(list) }];
}

export async function handleVaultGetSecret(args: unknown): Promise<TextContent[]> {
  const input = VaultGetSecretInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const store = lazyVaultStore();
  const meta = await store.getSecretMeta(caller, input.secret_id);
  if (meta === null) throw new Error('secret not found'); // 404-equivalent
  // The value is opened ONLY to learn its length — the plaintext never
  // leaves this function and is never serialized into the response.
  const value = await store.openSecretValue(caller, input.secret_id);
  const fresh = (await store.getSecretMeta(caller, input.secret_id)) ?? meta;
  return [{
    type: 'text',
    text: JSON.stringify({
      secret_id: meta.secret_id,
      name: meta.name,
      scope: meta.owner.user_id ? 'private' : 'team',
      service: meta.service,
      length: value.length,
      last_used_at: fresh.meta.last_used_at,
      status: 'active',
      value: VAULT_REDACTED_VALUE,
    }),
  }];
}

export async function handleVaultDeleteSecret(args: unknown): Promise<TextContent[]> {
  const input = VaultDeleteSecretInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyVaultStore().deleteSecret(caller, input.secret_id);
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultRotateSecret(args: unknown): Promise<TextContent[]> {
  const input = VaultRotateSecretInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyVaultStore().rotateSecret(caller, input.secret_id);
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultAudit(args: unknown): Promise<TextContent[]> {
  const input = VaultAuditInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const rows = await lazyVaultStore().listAudit(caller, {
    secretId: input.secret_id,
    limit: input.limit,
  });
  return [{ type: 'text', text: JSON.stringify(rows) }];
}

export async function handleVaultApproveService(args: unknown): Promise<TextContent[]> {
  const caller = getCaller();
  // Operator-only: untrusted callers are rejected BEFORE any parsing or
  // store interaction — error text is exactly 'operator only'.
  if (!caller.trusted) throw new Error('operator only');
  const input = VaultApproveServiceInput.parse(args);
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyVaultStore().grantApproval({
    caller,
    identity: input.identity,
    service: input.service,
    ttlDays: input.ttlDays,
  });
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultRevokeApproval(args: unknown): Promise<TextContent[]> {
  const caller = getCaller();
  // Operator-only: untrusted callers are rejected BEFORE any parsing or
  // store interaction — error text is exactly 'operator only'.
  if (!caller.trusted) throw new Error('operator only');
  const input = VaultRevokeApprovalInput.parse(args);
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyVaultStore().revokeApproval({
    caller,
    identity: input.identity,
    service: input.service,
  });
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultListApprovals(args: unknown): Promise<TextContent[]> {
  VaultListApprovalsInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const list = await lazyVaultStore().listApprovals(caller);
  return [{ type: 'text', text: JSON.stringify(list) }];
}

export async function handleVaultHttp(args: unknown): Promise<TextContent[]> {
  const input = VaultHttpInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await createCapability().vaultHttp({
    caller,
    secretId: input.secret_id,
    service: input.service,
    method: input.method,
    url: input.url,
    injectHeader: input.inject_header,
    injectScheme: input.inject_scheme,
    body: input.body,
    bodyTemplate: input.body_template,
    headers: input.headers,
  });
  // CapabilityResult JSON only — blocked reasons, never the secret.
  return [{ type: 'text', text: JSON.stringify(result) }];
}

export async function handleVaultInstagramLogin(args: unknown): Promise<TextContent[]> {
  const input = VaultInstagramLoginInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await createCapability().instagramLogin({
    caller,
    secretId: input.secret_id,
    service: input.service,
    username: input.username,
  });
  // InstagramLoginResult JSON only — session material or blocked reason,
  // never the password.
  return [{ type: 'text', text: JSON.stringify(result) }];
}

// ── Katra Vault agent auth tools (F9) ──────────────────────────
// Same conventions as the F3 vault tools: callers come from getCaller();
// enrollment is operator-gated for OTHER identities (self-enrollment is the
// caller's own partition); the otpauth URI and raw session token appear in
// tool output exactly once; failures are static strings.

function lazyAuthService() {
  return createAuthService();
}

export async function handleAuthEnrollTotp(args: unknown): Promise<TextContent[]> {
  const caller = getCaller();
  // Operator-only for other identities — untrusted callers cannot name a
  // target identity through this tool at all (self-enrollment is done by
  // omitting nothing: identity must equal the caller, enforced in-service).
  if (!caller.trusted) throw new Error('operator only');
  const input = AuthEnrollTotpInput.parse(args);
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyAuthService().enrollTotp({
    caller,
    identity: input.identity,
    issuer: input.issuer,
    totpCode: input.totp_code,
  });
  if (!result.enrolled) throw new Error(result.reason ?? 'enrollment failed');
  return [{
    type: 'text',
    text: JSON.stringify({
      enrolled: true,
      identity: result.identity,
      otpauth_uri: result.otpauth_uri,
    }),
  }];
}

export async function handleAuthIssueSession(args: unknown): Promise<TextContent[]> {
  const input = AuthIssueSessionInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyAuthService().issueSession({
    caller,
    identity: input.identity,
    totpCode: input.totp_code,
  });
  if (!result.issued) throw new Error(result.reason ?? 'session issue failed');
  return [{
    type: 'text',
    text: JSON.stringify({ issued: true, token: result.token, expires_at: result.expires_at }),
  }];
}

export async function handleAuthRevokeSession(args: unknown): Promise<TextContent[]> {
  const input = AuthRevokeSessionInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const result = await lazyAuthService().revokeSession({
    caller,
    tokenHashOrPrefix: input.token_hash,
  });
  return [{ type: 'text', text: JSON.stringify({ revoked: result.revoked }) }];
}

export async function handleAuthSessionStatus(args: unknown): Promise<TextContent[]> {
  AuthSessionStatusInput.parse(args);
  const caller = getCaller();
  if (!is_database_connected()) return VAULT_DISCONNECTED;
  const list = await lazyAuthService().listSessions(caller);
  return [{ type: 'text', text: JSON.stringify(list) }];
}

async function createMCPServer() {
  // The server asks its memory who it is — the name presented to MCP
  // clients comes from the stored agent identity, not from code.
  const name = await getAgentIdentityName();
  return new Server(
    { name, version: '3.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } }
  );
}

/**
 * Costly or mutating tools that require a trusted caller (operator). Untrusted
 * client-key identities must not trigger LLM pipelines, filesystem scans or
 * shared-graph writes; the dispatcher refuses them before touching a handler.
 */
export const TRUSTED_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'trigger_reflection',
  'summarize_time_blocks',
  'run_operational_distillation',
  'decompose_goal',
  'scan_codebase',
  'sync_code_graph',
  'detect_patterns',
  'refine_skill',
  'configure_llm',
]);

export function registerHandlers(server: Server) {
  // Every handler (tools, resources, prompts) wraps invocation in
  // runWithCaller with the per-request AsyncLocalStorage caller. There is no
  // transport-level identity slot: a shared transport is never allowed to
  // carry or overwrite another request's identity.
  const resolveHandlerCaller = (): CallerIdentity => getCaller();

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // F1: wrap each tool invocation in runWithCaller so the caller identity
    // (resolved from loopback / the presented key) is visible to every
    // handler. The HTTP layer runs each request inside runWithCaller with the
    // identity derived from that request's own key.
    const caller = resolveHandlerCaller();
    return runWithCaller(caller, async () => {
      const { name, arguments: rawArgs } = request.params;
      if (TRUSTED_ONLY_TOOLS.has(name) && !caller.trusted) {
        return {
          content: [{
            type: 'text',
            text: '❌ Not authorized: this operation requires a trusted caller (operator).',
          }],
          isError: true,
        };
      }
      // SECURITY: pin user_id to the caller-bound identity for all tools.
      // Untrusted callers' supplied user_id is ignored (IDOR boundary);
      // trusted callers (loopback / admin key) may act for a named user.
      const args = rawArgs ? { ...rawArgs, user_id: resolveUserId((rawArgs as any).user_id) } : rawArgs;
      // ITER-4: a procedural pattern belongs to the identity that produced it,
      // so the identity observed below is the resolved caller (never a
      // caller-supplied id for an untrusted caller).
      const patternIdentity = resolveUserId((rawArgs as any)?.user_id);
      try {
      let result: TextContent[];
      switch (name) {
        case 'store_memory': result = await handleStoreMemory(args); break;
        case 'retract_memory': result = await handleRetractMemory(args); break;
        case 'search_memories': result = await searchMemories(args); break;
        case 'vector_search': result = await vectorSearch(args); break;
        case 'get_conversation_history': result = await handleGetHistory(args); break;
        case 'temporal_recall': result = await handleTemporalRecall(args); break;
        case 'temporal_search': result = await handleTemporalSearch(args); break;
        case 'get_time_block_summaries': result = await handleTimeBlockSummaries(args); break;
        case 'summarize_time_blocks': result = await handleSummarizeTimeBlocks(args); break;
        case 'detect_patterns': result = await handleDetectPatterns(args); break;
        case 'get_temporal_context': result = await handleTemporalContext(args); break;
        case 'get_journal': result = await handleGetJournal(args); break;
        case 'store_journal': result = await handleStoreJournal(args); break;
        case 'list_missions': result = await handleListMissions(args); break;
        case 'get_mission': result = await handleGetMission(args); break;
        case 'create_mission': result = await handleCreateMission(args); break;
      case 'update_mission_task': result = await handleUpdateMissionTask(args); break;
      case 'decompose_goal': result = await handleDecomposeGoal(args); break;
      case 'get_memory_diagnostics': result = await getMemoryDiagnostics(args); break;
        case 'get_background_status': result = await handleGetBackgroundStatus(args); break;
        case 'get_health': result = await handleGetHealth(); break;
        case 'explore_graph': result = await handleExploreGraph(args); break;
        case 'working_memory': result = await handleWorkingMemory(args); break;
        case 'get_auto_journal': result = await handleGetAutoJournal(args); break;
        case 'get_transaction_log': result = await handleGetTransactionLog(args); break;
        case 'get_heartbeat_status': result = await handleGetHeartbeatStatus(args); break;
        case 'list_assets': result = await handleListAssets(args); break;
        case 'get_memory_scope': result = await handleGetMemoryScope(); break;
        case 'set_memory_scope': result = await handleSetMemoryScope(args); break;
        case 'get_llm_config': result = await handleGetLLMConfig(); break;
        case 'configure_llm': result = await handleConfigureLLM(args); break;
        case 'get_daily_reflection': result = await getDailyReflection(args); break;
        case 'get_emotional_context': result = await handleGetEmotionalContext(args); break;
        case 'get_affect_state': result = await handleGetAffectState(args); break;
        case 'record_feeling': result = await handleRecordFeeling(args); break;
        case 'search_by_feeling': result = await handleSearchByFeeling(args); break;
        case 'get_philosophical_insights': result = await handleGetPhilosophicalInsights(args); break;
        case 'get_unresolved_threads': result = await getUnresolvedThreads(args); break;
        case 'resolve_thread': result = await handleResolveThread(args); break;
        case 'get_reflection_arc': result = await handleGetReflectionArc(args); break;
        case 'trigger_reflection': result = await handleTriggerReflection(args); break;
        case 'get_memory_decay_stats': result = await handleGetMemoryDecayStats(args); break;
        case 'get_anomaly_report': result = await getAnomalyReport(args); break;
        case 'get_quarantined_memories': result = await handleGetQuarantinedMemories(args); break;
        case 'get_salience_state': result = await handleGetSalienceState(); break;
        case 'get_attention_report': result = await handleGetAttentionReport(); break;
        case 'get_drive_state': result = await handleGetDriveState(); break;
        case 'get_source_trust': result = await handleGetSourceTrust(args); break;
        case 'get_error_report': result = await getErrorReport(); break;
        case 'get_action_policy': result = await handleGetActionPolicy(args); break;
        case 'get_identity_kernel': result = await handleGetIdentityKernel(args); break;
        case 'get_my_identity': result = await handleGetMyIdentity(args); break;
        case 'get_my_personality': result = await handleGetMyPersonality(args); break;
        case 'get_mind_wander': result = await handleGetMindWander(args); break;
        case 'get_agent_beliefs': result = await handleGetAgentBeliefs(args); break;
        case 'get_procedural_templates': result = await handleGetProceduralTemplates(args); break;
        case 'search_katra_skills': result = await handleSearchKatraSkills(args); break;
        case 'load_katra_skill': result = await handleLoadKatraSkill(args); break;
        case 'list_katra_skills': result = await handleListKatraSkills(args); break;
        case 'request_skill': result = await handleRequestSkill(args); break;
        case 'get_skill_feedback': result = await handleGetSkillFeedback(args); break;
        case 'get_skill_activation_context': result = await handleGetSkillActivationContext(args); break;
        case 'run_operational_distillation': result = await handleRunOperationalDistillation(args); break;
        case 'list_skill_candidates': result = await handleListSkillCandidates(args); break;
        case 'record_skill_outcome': result = await handleRecordSkillOutcome(args); break;
        case 'list_skill_feedback': result = await handleListSkillFeedback(args); break;
        case 'refine_skill': result = await handleRefineSkill(args); break;
        case 'scan_codebase': result = await handleScanCodebase(args); break;
        case 'sync_code_graph': result = await handleSyncCodeGraph(args); break;
        case 'code_graph_status': result = await handleCodeGraphStatus(args); break;
        case 'vault_put_secret': result = await handleVaultPutSecret(args); break;
        case 'vault_list_secrets': result = await handleVaultListSecrets(args); break;
        case 'vault_get_secret': result = await handleVaultGetSecret(args); break;
        case 'vault_delete_secret': result = await handleVaultDeleteSecret(args); break;
        case 'vault_rotate_secret': result = await handleVaultRotateSecret(args); break;
        case 'vault_audit': result = await handleVaultAudit(args); break;
        case 'vault_approve_service': result = await handleVaultApproveService(args); break;
        case 'vault_revoke_approval': result = await handleVaultRevokeApproval(args); break;
        case 'vault_list_approvals': result = await handleVaultListApprovals(args); break;
        case 'vault_http': result = await handleVaultHttp(args); break;
        case 'vault_instagram_login': result = await handleVaultInstagramLogin(args); break;
        case 'auth_enroll_totp': result = await handleAuthEnrollTotp(args); break;
        case 'auth_issue_session': result = await handleAuthIssueSession(args); break;
        case 'auth_revoke_session': result = await handleAuthRevokeSession(args); break;
        case 'auth_session_status': result = await handleAuthSessionStatus(args); break;
        case 'create_mission_v2':
        case 'get_mission_state':
        case 'submit_state_delta':
        case 'list_state_deltas':
        case 'query_epistemic_ledger':
        case 'compile_cognitive_baton':
        case 'get_cognitive_baton':
        case 'checkpoint_mission':
        case 'resume_mission':
        case 'set_mission_shared_id':
          // contract #5: with the flag off these tools must be indistinguishable
          // from not existing — the dispatch itself throws Unknown tool.
          result = await dispatchCognitiveTool(name, args, caller); break;
        case 'create_cognitive_work_item':
        case 'get_cognitive_queue':
        case 'explain_scheduler_decision':
          // Phase-4 criterion 13: same indistinguishability standard for the
          // scheduler tools — flag off means plain Unknown tool.
          result = await dispatchSchedulerTool(name, args, caller); break;
        case 'list_uncertainties':
        case 'evaluate_triggers':
        case 'trace_assumption_dependencies':
        case 'invalidate_decision':
        case 'propose_experiment':
        case 'record_experiment_result':
        case 'get_trigger_report':
        case 'create_blind_work_item':
        case 'record_trigger_outcome':
        case 'get_hypothesis_diversity':
          // Phase-5 criterion 24: flag off → plain Unknown tool.
          result = await dispatchUncertaintyTool(name, args, caller); break;
        case 'set_scheduler_mode':
        case 'opt_in_mission':
        case 'revoke_mission_opt_in':
        case 'get_allocation_evidence':
        case 'acknowledge_evidence':
        case 'get_activation_ledger':
        case 'get_allocation_counterfactual':
        case 'record_allocator_observation':
        case 'get_scheduler_recommendation':
        case 'propose_skill_candidate':
        case 'run_skill_replay':
        case 'start_skill_canary':
        case 'complete_skill_canary':
        case 'promote_skill_version':
        case 'pin_skill_version':
        case 'get_skill_candidate_state':
          // Phase 6/8: reachable whenever the cognitive plane is enabled (mode
          // transitions start from `off`); gate checks live in the activation
          // service and read stored records only. Plane off → Unknown tool.
          result = await dispatchActivationTool(name, args, caller); break;
        case 'run_focused_consolidation':
        case 'get_salience_trace':
          // ITER-5 (Phase 3): gated on FOCUSED_IMAGINATION alone — with the
          // flag off the dispatch throws the plain unknown-tool error, so the
          // surface is indistinguishable from not existing.
          result = await dispatchFocusedTool(name, args, caller); break;
        case 'generate_imagination_seeds':
        case 'get_idea_archive':
          // ITER-6 (Phase 4): same flag, same gate, same guarantee — the
          // imagination tools vanish with the flag rather than degrading.
          result = await dispatchImaginationTool(name, args, caller); break;
        case 'run_imagination_cycle':
        case 'get_creative_baton':
        case 'promote_creative_baton':
        case 'baton_candidates_to_work_items':
        case 'record_candidate_outcome':
          // ITER-7 (Phase 5): the family is gated on FOCUSED_IMAGINATION and
          // promotion additionally on CREATIVE_BATON_PROMOTION; the dispatcher
          // re-checks both, so a tool whose flag went off throws the plain
          // unknown-tool error and writes nothing.
          result = await dispatchCreativeBatonTool(name, args, caller); break;
        case 'get_imagination_metrics':
        case 'record_experiment_observation':
          // ITER-9 (Phase 7): the observability pair, gated on
          // FOCUSED_IMAGINATION like the rest of the family. The dispatcher
          // re-checks the flag (plain `Unknown tool` with it off) and the write
          // additionally refuses an untrusted caller before touching a row.
          result = await dispatchImaginationObservabilityTool(name, args, caller); break;
        case 'assign_thinking_mode':
        case 'get_active_mode':
        case 'create_inheritance_envelope':
        case 'allocate_cognitive_portfolio':
        case 'plan_independent_first_pass':
        case 'synthesize_portfolios':
          // ITER-8 (Phase 6): the cognitive-team family, gated on
          // COGNITIVE_TEAM_ALLOCATION alone; the dispatcher re-checks the flag,
          // so with it off every one of these throws the plain unknown-tool
          // error, writes nothing and makes no model call.
          result = await dispatchCognitiveTeamTool(name, args, caller); break;
        default: throw new Error(`Unknown tool: ${name}`);
      }
      // ── Cerebellum: procedural pattern observation ──────────
      // Record every tool call so Katra learns which patterns
      // are frequent and reliable. After 5+ identical patterns,
      // they become "habits" (procedural templates) — persisted per
      // identity, so one identity never reads another's habits.
      try {
        SelfModelService.get_instance().recordToolPattern(
          patternIdentity,
          name,
          (args || {}) as Record<string, unknown>,
          true
        );
      } catch { /* non-critical */ }

      // ── Affect: a successful tool call is the mild positive, low-arousal stimulus ──
      // This is the autonomic channel: it fires whether or not the model remembered to think about
      // how it felt, which is the whole point of putting the engine in the core.
      try {
        if (!name.startsWith('get_affect') && name !== 'record_feeling') {
          void affectEngine.observe(patternIdentity, stimulusFromToolCall(name, true));
        }
      } catch { /* non-critical */ }

      return { content: result, isError: false };
    } catch (error) {
      // Record failed tool calls too — the Cerebellum learns from failures
      try {
        SelfModelService.get_instance().recordToolPattern(
          patternIdentity,
          name,
          (args || {}) as Record<string, unknown>,
          false
        );
      } catch { /* non-critical */ }
      // ── Affect: a failed tool call is the strong negative, high-arousal stimulus ──
      // This is the signal that stops the state being a restatement of whatever text happened to be
      // ingested: a retry storm with no prose in it still moves the state.
      try {
        void affectEngine.observe(patternIdentity, stimulusFromToolCall(name, false));
      } catch { /* non-critical */ }
      const message = error instanceof Error ? error.message : String(error);
      return { content: [{ type: 'text', text: `❌ Error: ${message}` }], isError: true };
    }
    });
  });

  // ── Resources ──────────────────────────────────────────────

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: 'memory://episodic/{user_id}',
        name: 'Episodic Memory',
        description: 'Recent chronological conversation events. Returns 20 most recent events.',
        mimeType: 'text/plain',
      },
      {
        uri: 'memory://semantic/{user_id}',
        name: 'Semantic Facts',
        description: 'Established facts and knowledge. Returns top 15 by confidence.',
        mimeType: 'text/plain',
      },
      {
        uri: 'memory://temporal/{user_id}',
        name: 'Temporal Context',
        description: 'Current temporal context: recent events, working memory, session metadata.',
        mimeType: 'text/plain',
      },
      {
        uri: 'memory://missions/{user_id}',
        name: 'Active Missions',
        description: 'Active goals/missions with task tree, progress, and journal.',
        mimeType: 'text/plain',
      },
      {
        uri: 'memory://graph',
        name: 'Knowledge Graph Stats',
        description: 'Graph statistics: nodes, edges, queue depth.',
        mimeType: 'text/plain',
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    return runWithCaller(resolveHandlerCaller(), async () => {
    const uri = request.params.uri as string;
    if (!is_database_connected()) {
      return { contents: [{ uri, mimeType: 'text/plain', text: '⚠️ MongoDB not connected.' }] };
    }

    const db = get_database();
    const match = uri.match(/^memory:\/\/([^/]+)\/(.+)$/);
    const type = match ? match[1] : '';
    let requestedUserId: string | undefined;
    if (match) {
      try {
        requestedUserId = decodeURIComponent(match[2]);
      } catch {
        requestedUserId = undefined;
      }
    }
    // resolveUserId pins untrusted callers to the explicitly-resolved handler
    // identity (cross-identity resource reads are rejected by construction).
    const userId = resolveUserId(requestedUserId);
    const scopeFilter = await buildScopeFilter(userId);

    switch (type) {
      case 'episodic': {
        const events = await db.collection('episodic_events').find(scopeFilter).sort({ timestamp: -1 }).limit(20).toArray();
        const text = [`## Episodic — ${userId}`, `*${events.length} events*\n`,
          ...events.map((e: any) => `[${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.content?.message || JSON.stringify(e.content)}`)];
        return { contents: [{ uri, mimeType: 'text/plain', text: text.join('\n') }] };
      }
      case 'semantic': {
        const facts = await db.collection('semantic_facts').find(scopeFilter).sort({ confidence: -1 }).limit(15).toArray();
        const text = [`## Semantic — ${userId}`, `*${facts.length} facts*\n`,
          ...facts.map((f: any) => `[conf:${(f.confidence * 100).toFixed(0)}%] ${f.content}`)];
        return { contents: [{ uri, mimeType: 'text/plain', text: text.join('\n') }] };
      }
      case 'temporal': {
        const recent = await db.collection('episodic_events').find(scopeFilter).sort({ timestamp: -1 }).limit(10).toArray();
        let wm: unknown[] = [];
        try { wm = await working_memory_service.get_session_memory(userId, 'auto', 5); } catch { /* ignore */ }
        const text = [`## Temporal Context — ${userId}`, `### Recent (${recent.length})`,
          ...recent.map((e: any) => `[${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.content?.message || JSON.stringify(e.content).substring(0, 200)}`),
          '', `### Working Memory (${wm.length})`, ...wm.map((i: any) => `- ${JSON.stringify(i).substring(0, 300)}`)];
        return { contents: [{ uri, mimeType: 'text/plain', text: text.join('\n') }] };
      }
      case 'missions': {
        const missions = await db.collection('memory_missions').find(scopeFilter).sort({ created_at: -1 }).limit(10).toArray();
        const text = [`## Missions — ${userId}`, `*${missions.length} missions*\n`,
          ...missions.map((m: any) => `- [${m.status}] ${m.title || m.goal} (${m.tasks?.filter((t: any) => t.status === 'completed').length || 0}/${m.tasks?.length || 0})`)];
        return { contents: [{ uri, mimeType: 'text/plain', text: text.join('\n') }] };
      }
      case 'graph': {
        const sms = getSemanticMemoryService();
        const queue = getCompactionQueueService();
        const nodes = await sms.getAllNodes(userId);
        const edges = await sms.getTopEdges(userId, 20);
        const text = ['## Graph Stats', `Nodes: ${nodes.length} | Edges: ${edges.length} | Queue: ${queue.getQueueDepth()}`,
          '\n### Recent Nodes', ...nodes.slice(0, 10).map((n: any) => `- ${n.name || n.id} (${n.node_type || '?'})`),
          '\n### Top Edges', ...edges.slice(0, 10).map((e: any) => `- ${e.source || e.from} → ${e.target || e.to}`)];
        return { contents: [{ uri, mimeType: 'text/plain', text: text.join('\n') }] };
      }
      default:
        return { contents: [{ uri, mimeType: 'text/plain', text: `Unknown: ${type}. Available: episodic, semantic, temporal, missions, graph` }] };
    }
    });
  });

  // ── Prompts ──────────────────────────────────────────────────

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
      {
        name: 'memory-recall',
        description: 'Recall what we discussed about a specific topic, with temporal context.',
        arguments: [
          { name: 'topic', description: 'Topic to recall', required: true },
          { name: 'user_id', description: 'User ID', required: false },
        ],
      },
      {
        name: 'temporal-search',
        description: 'Search conversations within a time period.',
        arguments: [
          { name: 'time_period', description: 'e.g. "last week", "May 2026"', required: true },
          { name: 'topic', description: 'Optional topic filter', required: false },
          { name: 'user_id', description: 'User ID', required: false },
        ],
      },
      {
        name: 'mission-review',
        description: 'Review progress and status of an active mission.',
        arguments: [
          { name: 'mission_id', description: 'Mission ID', required: false },
          { name: 'user_id', description: 'User ID', required: false },
        ],
      },
      {
        name: 'explore-connections',
        description: 'Explore knowledge graph connections around a topic.',
        arguments: [
          { name: 'query', description: 'Topic to explore', required: true },
          { name: 'depth', description: 'Hops (1-4)', required: false },
        ],
      },
      {
        name: 'augmented-chat',
        description: 'Build full augmented context: temporal + semantic + graph + missions.',
        arguments: [
          { name: 'message', description: 'Current user message', required: true },
          { name: 'user_id', description: 'User ID', required: false },
          { name: 'session_id', description: 'Session ID', required: false },
        ],
      },
    ],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    return runWithCaller(resolveHandlerCaller(), async () => {
    const { name, arguments: promptArgs } = request.params;
    // Explicitly-resolved caller identity pins untrusted prompt expansions.
    const uid = resolveUserId((promptArgs as any)?.user_id);

    switch (name) {
      case 'memory-recall': {
        const topic = (promptArgs as any)?.topic || 'this topic';
        return {
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `I need to recall everything about "${topic}". Search episodic memory (temporal_search), semantic facts (search_memories), missions (list_missions), and knowledge graph (knowledge_graph_explore). User: ${uid}.`,
            },
          }],
        };
      }
      case 'temporal-search': {
        const period = (promptArgs as any)?.time_period || 'last week';
        const topic = (promptArgs as any)?.topic || '';
        return {
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Search for events ${period}${topic ? ` about "${topic}"` : ''}. Use temporal_recall for the date range and temporal_search for keyword matching. User: ${uid}.`,
            },
          }],
        };
      }
      case 'mission-review': {
        return {
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Review mission progress. List missions (list_missions), then get details (get_mission) for the active one. User: ${uid}.`,
            },
          }],
        };
      }
      case 'explore-connections': {
        const query = (promptArgs as any)?.query || 'this topic';
        const depth = (promptArgs as any)?.depth || 2;
        return {
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Explore knowledge graph connections around "${query}" with depth ${depth}. Use knowledge_graph_explore.`,
            },
          }],
        };
      }
      case 'augmented-chat': {
        const msg = (promptArgs as any)?.message || '';
        const sid = (promptArgs as any)?.session_id || 'default';
        return {
          messages: [{
            role: 'user',
            content: {
              type: 'text',
              text: `Build full context for: "${msg}". Call get_temporal_context (session=${sid}), search_memories, list_missions, and detect_patterns. User: ${uid}.`,
            },
          }],
        };
      }
      default:
        throw new Error(`Unknown prompt: ${name}`);
    }
    });
  });
}

// ── HTTP Server ────────────────────────────────────────────────────

/**
 * Session/transport registry bounds. Without these a client that initializes
 * sessions and never closes them — or a request that fails after connect() —
 * left unbounded Server+Transport objects in memory forever.
 */
export const MAX_MCP_TRANSPORTS = 256;
export const MCP_TRANSPORT_IDLE_TTL_MS = 30 * 60 * 1000;
const MCP_TRANSPORT_REAP_INTERVAL_MS = 60 * 1000;

interface TransportRegistryEntry<T extends { close?: () => unknown } = StreamableHTTPServerTransport> {
  transport: T;
  lastActivity: number;
  /** Resolved caller user_id that created this session. */
  ownerUserId: string;
}

/**
 * Bind a session to its creator: a request reusing an mcp-session-id from a
 * different resolved caller is rejected with 403 rather than served.
 */
export function checkMcpSessionOwner(
  entry: Pick<TransportRegistryEntry, 'ownerUserId'> | undefined,
  caller: Pick<CallerIdentity, 'user_id'>,
): { ok: true } | { ok: false; status: 403; error: string } {
  if (!entry) return { ok: true };
  if (entry.ownerUserId === caller.user_id) return { ok: true };
  return {
    ok: false,
    status: 403,
    error: 'Forbidden: MCP session belongs to a different caller',
  };
}

// ── MCP rate limiting ──────────────────────────────────────────────
// Per-caller in-memory sliding-window limiter for `/mcp` POSTs: a general
// request cap plus a tighter cap for expensive tools parsed from the
// JSON-RPC `tools/call` body. State is pruned on every check and by the
// periodic reaper, and bounded by a max-entry cap so it cannot grow forever.

export const MCP_RATE_LIMIT_GENERAL_MAX = 120;
export const MCP_RATE_LIMIT_GENERAL_WINDOW_MS = 60_000;
export const MCP_RATE_LIMIT_EXPENSIVE_MAX = 5;
export const MCP_RATE_LIMIT_EXPENSIVE_WINDOW_MS = 60_000;
export const MCP_RATE_LIMIT_MAX_ENTRIES = 4096;

/** Expensive tools get the tighter bucket (LLM pipelines / filesystem scans). */
export const MCP_EXPENSIVE_TOOLS: ReadonlySet<string> = new Set([
  'trigger_reflection',
  'summarize_time_blocks',
  'run_operational_distillation',
  'decompose_goal',
  'scan_codebase',
  'sync_code_graph',
  'refine_skill',
]);

export interface McpRateLimitResult {
  allowed: boolean;
  retryAfterSec: number;
  scope?: 'general' | 'expensive';
}

export interface McpRateLimiterOptions {
  generalMax?: number;
  generalWindowMs?: number;
  expensiveMax?: number;
  expensiveWindowMs?: number;
  maxEntries?: number;
}

interface McpRateLimitEntry {
  general: number[];
  expensive: number[];
  lastSeen: number;
}

export class McpRateLimiter {
  private readonly entries = new Map<string, McpRateLimitEntry>();
  private readonly generalMax: number;
  private readonly generalWindowMs: number;
  private readonly expensiveMax: number;
  private readonly expensiveWindowMs: number;
  private readonly maxEntries: number;

  constructor(options: McpRateLimiterOptions = {}) {
    this.generalMax = options.generalMax ?? MCP_RATE_LIMIT_GENERAL_MAX;
    this.generalWindowMs = options.generalWindowMs ?? MCP_RATE_LIMIT_GENERAL_WINDOW_MS;
    this.expensiveMax = options.expensiveMax ?? MCP_RATE_LIMIT_EXPENSIVE_MAX;
    this.expensiveWindowMs = options.expensiveWindowMs ?? MCP_RATE_LIMIT_EXPENSIVE_WINDOW_MS;
    this.maxEntries = Math.max(1, options.maxEntries ?? MCP_RATE_LIMIT_MAX_ENTRIES);
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * Evict idle entries (older than the longest window) and then the oldest
   * entries until the size cap is met. Returns the evicted caller keys.
   */
  prune(now: number = Date.now(), maxEntries: number = this.maxEntries): string[] {
    const evicted: string[] = [];
    const maxWindowMs = Math.max(this.generalWindowMs, this.expensiveWindowMs);
    for (const [key, entry] of this.entries) {
      if (now - entry.lastSeen > maxWindowMs) {
        this.entries.delete(key);
        evicted.push(key);
      }
    }
    if (this.entries.size > maxEntries) {
      const oldestFirst = [...this.entries.entries()].sort((a, b) => a[1].lastSeen - b[1].lastSeen);
      for (const [key] of oldestFirst) {
        if (this.entries.size <= maxEntries) break;
        this.entries.delete(key);
        evicted.push(key);
      }
    }
    return evicted;
  }

  reset(): void {
    this.entries.clear();
  }

  check(
    key: string,
    toolNames: readonly string[] = [],
    now: number = Date.now(),
  ): McpRateLimitResult {
    this.prune(now);
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      this.prune(now, this.maxEntries - 1);
    }
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { general: [], expensive: [], lastSeen: now };
      this.entries.set(key, entry);
    }
    entry.lastSeen = now;
    entry.general = entry.general.filter((t) => now - t < this.generalWindowMs);
    entry.expensive = entry.expensive.filter((t) => now - t < this.expensiveWindowMs);

    const isExpensive = toolNames.some((name) => MCP_EXPENSIVE_TOOLS.has(name));
    const generalDenied = entry.general.length + 1 > this.generalMax;
    const expensiveDenied = isExpensive && entry.expensive.length + 1 > this.expensiveMax;
    if (generalDenied || expensiveDenied) {
      const scope: 'general' | 'expensive' = expensiveDenied ? 'expensive' : 'general';
      const bucket = scope === 'expensive' ? entry.expensive : entry.general;
      const windowMs = scope === 'expensive' ? this.expensiveWindowMs : this.generalWindowMs;
      const oldest = bucket.length > 0 ? Math.min(...bucket) : now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec, scope };
    }

    entry.general.push(now);
    if (isExpensive) entry.expensive.push(now);
    return { allowed: true, retryAfterSec: 0 };
  }
}

export const mcpRateLimiter = new McpRateLimiter();

/** Stable per-caller limiter key: hashed API key, caller user_id, or loopback. */
export function mcpRateLimitKey(
  req: Pick<IncomingMessage, 'headers' | 'socket'>,
  caller?: CallerIdentity | null,
): string {
  const token = extractPresentedKey(req.headers as Record<string, string | string[] | undefined>);
  if (token) return `key:${hashApiKey(token).slice(0, 16)}`;
  if (caller?.user_id) return `user:${caller.user_id}`;
  const remote = req.socket?.remoteAddress;
  return `loopback:${remote ?? 'local'}`;
}

/** Collect every JSON-RPC `tools/call` tool name from a single or batch body. */
export function extractMcpToolCallNames(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const msg = message as { method?: unknown; params?: { name?: unknown } };
    if (msg.method === 'tools/call' && typeof msg.params?.name === 'string') {
      names.push(msg.params.name);
    }
  }
  return names;
}

function extractJsonRpcId(body: unknown): unknown {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const msg = message as { id?: unknown };
    if (msg.id !== undefined) return msg.id;
  }
  return null;
}

export interface McpRateLimitDecision {
  allowed: boolean;
  retryAfterSec?: number;
  body?: {
    jsonrpc: '2.0';
    error: { code: number; message: string };
    id: unknown;
  };
}

/**
 * Evaluate the `/mcp` POST rate limit for a parsed JSON-RPC body. Exported so
 * the HTTP wiring can be tested without binding a socket.
 */
export function evaluateMcpRateLimit(
  body: unknown,
  req: Pick<IncomingMessage, 'headers' | 'socket'>,
  caller: CallerIdentity | null | undefined,
  now: number = Date.now(),
  limiter: McpRateLimiter = mcpRateLimiter,
): McpRateLimitDecision {
  const toolNames = extractMcpToolCallNames(body);
  const result = limiter.check(mcpRateLimitKey(req, caller), toolNames, now);
  if (result.allowed) return { allowed: true };
  return {
    allowed: false,
    retryAfterSec: result.retryAfterSec,
    body: {
      jsonrpc: '2.0',
      error: {
        code: -32029,
        message: result.scope === 'expensive'
          ? 'Too many requests for expensive tool'
          : 'Too many requests',
      },
      id: extractJsonRpcId(body),
    },
  };
}

/**
 * Prune a transport registry in place: evict entries idle past the TTL, then
 * evict the oldest entries until the size cap is met. Returns the evicted
 * session ids. Closing an evicted transport is best-effort.
 */
export function pruneTransportRegistry<T extends { close?: () => unknown }>(
  registry: Map<string, TransportRegistryEntry<T>>,
  now: number = Date.now(),
  options: { idleTtlMs?: number; maxEntries?: number } = {},
): string[] {
  const idleTtlMs = options.idleTtlMs ?? MCP_TRANSPORT_IDLE_TTL_MS;
  const maxEntries = options.maxEntries ?? MAX_MCP_TRANSPORTS;
  const evicted: string[] = [];
  const evict = (sessionId: string): void => {
    const entry = registry.get(sessionId);
    if (!entry) return;
    registry.delete(sessionId);
    evicted.push(sessionId);
    try {
      const result = entry.transport.close?.();
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      /* best-effort close */
    }
  };
  for (const [sessionId, entry] of registry) {
    if (now - entry.lastActivity > idleTtlMs) evict(sessionId);
  }
  if (registry.size > maxEntries) {
    const oldestFirst = [...registry.entries()].sort((a, b) => a[1].lastActivity - b[1].lastActivity);
    for (const [sessionId] of oldestFirst) {
      if (registry.size <= maxEntries) break;
      evict(sessionId);
    }
  }
  return evicted;
}

const transports = new Map<string, TransportRegistryEntry>();
let transportReaper: ReturnType<typeof setInterval> | null = null;

async function startHTTPServer(): Promise<void> {
  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Public health probe — exempt from auth (F1 boundary: "the public
    // health endpoint shape" stays public; compose healthchecks and load
    // balancers call it without a key).
    if (req.url === '/health') {
      const mongoOk = is_database_connected();
      const redisOk = await is_redis_healthy();
      const llmStatus = llmService.getServiceStatus();

      // Build the report here. This used to reference an `integrityReport`
      // that only existed in another function's scope, so every request to
      // this endpoint threw ReferenceError and killed the process.
      // Guarded so a failing integrity check degrades the response instead
      // of taking the server down.
      let integrityReport: unknown = null;
      try {
        integrityReport = await MemoryIntegrityService.get_instance().getIntegrityReport();
      } catch (error) {
        console.error('Health check: integrity report failed:', error);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        version: '3.0.0',
        transport: 'http-sse',
        services: {
          mongodb: mongoOk ? 'connected' : 'disconnected',
          redis: redisOk ? 'connected' : 'disconnected',
          llm: llmStatus.available ? `${llmStatus.provider}` : 'unavailable',
          embeddings: embeddingService.isReady ? 'ready' : 'unavailable',
        },
        memory_integrity: integrityReport,
        active_sessions: transports.size,
        auth: {
          required: isMcpAuthConfigured(),
          methods: ['X-MCP-Auth', 'Authorization: Bearer'],
        },
      }));
      return;
    }

    // F1: resolve the caller identity for this request (loopback / presented key).
    // Headers only — never read a key from the request URL (retired carrier).
    const callerIdentity = await resolveCallerIdentity({ socket: req.socket, headers: req.headers });
    if (!(await validateAuth(req, callerIdentity))) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized. Authenticate via X-MCP-Auth or Authorization: Bearer with a key mapped in client_keys' }));
      return;
    }

    // F2.2: tenant resolution parity with REST — in multi-tenant mode the
    // presented key must resolve to a tenant (or the admin key); a missing or
    // unresolved key is rejected before any work starts.
    const tenantResolution = await resolveMcpTenant(req);
    if (!tenantResolution.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unauthorized. ${tenantResolution.reason} — a valid tenant API key is required` }));
      return;
    }

    // F1: run the whole request inside the caller identity so every tool
    // invocation is attributed to the caller's user_id.
    // F2.2: and inside the resolved tenant context (ALS) in multi-tenant mode.
    const wrapped = await withMcpTenant(req, () => runWithCaller(callerIdentity ?? getCaller(), async () => {

    if (req.url === '/mcp') {
      // Opportunistic reaper on every request as well as the interval timer:
      // an idle session is never served after its TTL.
      pruneTransportRegistry(transports, Date.now());
      const requestCaller = callerIdentity ?? getCaller();
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      let transport: StreamableHTTPServerTransport | undefined;
      let body: unknown = undefined;
      if (req.method === 'POST') {
        body = await readRequestBody(req);
        const limited = evaluateMcpRateLimit(body, req, requestCaller);
        if (!limited.allowed) {
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': String(limited.retryAfterSec ?? 1),
          });
          res.end(JSON.stringify(limited.body));
          return;
        }
      }
      if (sessionId) {
        const entry = transports.get(sessionId);
        if (entry) {
          const ownership = checkMcpSessionOwner(entry, requestCaller);
          if (!ownership.ok) {
            res.writeHead(ownership.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: ownership.error }));
            return;
          }
          entry.lastActivity = Date.now();
          transport = entry.transport;
        }
      }

      let isNewTransport = false;
      let createdServer: Server | undefined;
      let retained = false;

      const cleanupNewTransport = async (): Promise<void> => {
        if (!isNewTransport) return;
        if (transport?.sessionId) transports.delete(transport.sessionId);
        try {
          await transport?.close();
        } catch {
          /* best-effort close */
        }
        try {
          await createdServer?.close();
        } catch {
          /* best-effort close */
        }
      };

      try {
        if (!transport) {
          isNewTransport = true;
          const isInitRequest = body &&
            (Array.isArray(body)
              ? (body as any[]).some((m: any) => m.method === 'initialize')
              : (body as any).method === 'initialize');

          // Some MCP clients (e.g., OpenCode) do not reliably propagate the
          // Mcp-Session-Id header after initialization, or send a stale session
          // ID after the server restarts. Fall back to a stateless transport for
          // any non-initialize request that cannot be mapped to an active session.
          if (!isInitRequest) {
            transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
            (transport as any)._webStandardTransport._initialized = true;
            console.log('MCP stateless transport created for unmapped request');
          } else {
            transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
          }

          transport.onerror = (err) => {
            console.error('MCP transport error:', err.message);
          };
          // Create a new Server instance per transport — the SDK's Server class
          // only allows one transport connection at a time.
          createdServer = await createMCPServer();
          // F1: the handler reads the per-request AsyncLocalStorage caller
          // (runWithCaller wraps each request with its own key's identity).
          registerHandlers(createdServer);
          await createdServer.connect(transport);
          transport.onclose = () => {
            const closedId = transport!.sessionId;
            if (closedId) transports.delete(closedId);
          };
          // Store after handleRequest — sessionId is still undefined here and
          // is assigned during the initialize request.
        }

        if (req.method === 'GET') {
          // The SDK's StreamableHTTPServerTransport has a bug in the Node.js
          // adapter where GET SSE streams produce an empty response. Return 405
          // to signal that we don't support standalone SSE streams. The client
          // SDK handles 405 gracefully (POST-only mode).
          // IMPORTANT: OpenClaw must use transport: "streamable-http", NOT "sse".
          res.writeHead(405, { 'Allow': 'POST', 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'SSE GET not supported — use POST-only streamable-http transport. OpenClaw: set transport to "streamable-http", not "sse".'
            },
            id: null
          }));
          return;
        }
        if (req.method === 'DELETE') {
          await transport.handleRequest(req, res, undefined);
          if (transport.sessionId) transports.delete(transport.sessionId);
          return;
        }
        await transport.handleRequest(req, res, body);
        // After handleRequest, sessionId is set (for initialize requests).
        // Store the transport under the real session ID and enforce the cap.
        // Stateless transports (no sessionId) are never retained.
        if (transport.sessionId) {
          const existing = transports.get(transport.sessionId);
          if (existing) {
            existing.lastActivity = Date.now();
            existing.transport = transport;
          } else {
            transports.set(transport.sessionId, {
              transport,
              lastActivity: Date.now(),
              ownerUserId: requestCaller.user_id,
            });
            pruneTransportRegistry(transports, Date.now(), { maxEntries: MAX_MCP_TRANSPORTS });
          }
          retained = true;
        }
      } catch (error) {
        console.error('MCP request error:', error);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
        }
      } finally {
        if (!retained) await cleanupNewTransport();
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found', endpoints: ['/mcp', '/health'] }));
    }));
    if (!wrapped.ok) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unauthorized. ${wrapped.reason} — a valid tenant API key is required` }));
    }
  });

  // Bound the registry with a periodic idle reaper (unref'd so it never keeps
  // the process alive by itself).
  if (!transportReaper) {
    transportReaper = setInterval(() => {
      pruneTransportRegistry(transports, Date.now());
      mcpRateLimiter.prune(Date.now());
    }, MCP_TRANSPORT_REAP_INTERVAL_MS);
    transportReaper.unref?.();
  }

  const identityName = await getAgentIdentityName();
  httpServer.listen(getMcpPort(), getMcpHost(), () => {
    console.error(`🚀 ${identityName} MCP Server v3.0 running on http://${getMcpHost()}:${getMcpPort()}`);
    console.error(`   MCP endpoint: http://${getMcpHost()}:${getMcpPort()}/mcp`);
    console.error(`   Health:       http://${getMcpHost()}:${getMcpPort()}/health`);
    console.error(`   Mode:         ${identityName} Cognitive Memory`);
  });
}

// ── Stdio Mode ─────────────────────────────────────────────────────

async function startStdioServer(): Promise<void> {
  // Require MCP auth to be configured even in stdio mode.
  // Stdio is local-only but should still gate access behind an API key
  // to prevent unauthorized local processes from reading/writing memory.
  if (!isMcpAuthConfigured()) {
    console.error('❌ MCP_API_KEY not configured. Set MCP_API_KEY in .env to enable the MCP server.');
    process.exit(1);
  }
  const server = await createMCPServer();
  registerHandlers(server);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`🚀 ${await getAgentIdentityName()} MCP Server v3.0 running on stdio`);
}

// ── Helpers ────────────────────────────────────────────────────────

function readRequestBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const MAX_BODY_SIZE = 10 * 1024 * 1024; // 10MB
    const chunks: Buffer[] = [];
    let totalSize = 0;
    req.on('data', (chunk: Buffer) => {
      totalSize += chunk.length;
      if (totalSize > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error('Request body exceeds 10MB limit'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : undefined);
      } catch { resolve(undefined); }
    });
    req.on('error', reject);
  });
}

// ── Exported Functions ─────────────────────────────────────────────

/**
 * Start the MCP server (HTTP mode). Called from index.ts.
 * Services must already be initialized.
 */
export async function startMcpServer(port?: number, host?: string): Promise<void> {
  if (port) process.env.MCP_PORT = String(port);
  if (host) process.env.MCP_HOST = host;
  await initializeServices();
  await startHTTPServer();
}

/**
 * Start the MCP server in stdio mode. Used when run standalone with --stdio flag.
 */
export async function startMcpStdio(): Promise<void> {
  await initializeServices();
  await startStdioServer();
}

// ── Standalone Entrypoint ──────────────────────────────────────────
// When run directly (not imported), start the server.
if (import.meta.url === `file://${process.argv[1]}`) {
  (async () => {
    if (USE_STDIO) {
      await startMcpStdio();
    } else {
      await startMcpServer();
    }
  })().catch((error) => {
    console.error('❌ Fatal error:', error);
    process.exit(1);
  });
}
