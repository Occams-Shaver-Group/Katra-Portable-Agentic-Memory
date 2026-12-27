/**
 * Orchestration — MCP diagnostics & config handlers (F2.18).
 *
 * The seven inline system / diagnostics MCP handlers —
 * get_background_status, get_health, get_heartbeat_status, get_memory_scope,
 * set_memory_scope, get_llm_config and configure_llm — and their two zod
 * input schemas live here so mcp-server.ts stays a transport/dispatch layer.
 * Handler bodies, output text formats and schemas are unchanged.
 *
 * Dependencies are limited to infrastructure, memory and utility services —
 * never mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { get_database, is_database_connected } from '../../database/connection.js';
import { is_redis_healthy } from '../../database/redis-connection.js';
import { llmService, get_llm_config_from_db, save_llm_config_to_db } from '../infrastructure/llm-service.js';
import { embeddingService } from '../infrastructure/embedding-service.js';
import { MemoryIntegrityService } from '../infrastructure/memory-integrity.js';
import { getMemoryScope, invalidateScopeCache } from '../memory/memory-scope-service.js';
import { isKatraAuthConfigured } from '../../utils/api-key-manager.js';
import { getCaller } from '../../kernel/auth/caller-identity.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

// ── Zod schemas ────────────────────────────────────────────────────

export const SetMemoryScopeInput = z.object({
  mode: z.enum(['personal', 'shared', 'hybrid']).describe('Memory scope mode'),
  shared_id: z.string().optional().describe('Shared ID for communal memory (required for shared/hybrid modes)'),
  hybrid_visible_user_ids: z.array(z.string()).optional().describe('User IDs visible in hybrid mode (in addition to caller)'),
});

export const ConfigureLLMInput = z.object({
  provider: z.enum(['deepseek', 'openai', 'moonshot', 'ollama', 'custom']).describe('LLM provider name'),
  api_key: z.string().describe('API key for the provider (not required for ollama)'),
  base_url: z.string().optional().describe('Base URL for the provider API (defaults applied per provider)'),
  model: z.string().optional().describe('Model name (defaults applied per provider)'),
});

// ── Diagnostic handlers ────────────────────────────────────────────

export async function handleGetBackgroundStatus(_args: unknown): Promise<TextContent[]> {
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const db = get_database();
  const unprocessed = await db.collection('episodic_events').countDocuments({ 'metadata.processed': { $ne: true } });

  const lastProcessed = await db.collection('episodic_events')
    .find({ 'metadata.processed': true }).sort({ 'metadata.processed_at': -1 }).limit(1).toArray();

  const lines = [
    '## Background Processor',
    `| Metric | Value |`,
    `|--------|-------|`,
    `| Interval | 30s |`,
    `| Unprocessed | ${unprocessed} |`,
    `| Last Processed | ${lastProcessed[0]?.metadata?.processed_at ? new Date(lastProcessed[0].metadata.processed_at).toISOString() : 'N/A'} |`,
    `| Embedding Model | ${embeddingService.modelName} |`,
    `| Model Ready | ${embeddingService.isReady ? '✅' : '❌'} |`,
    '',
    unprocessed > 100
      ? `⚠️ Backlog: ${unprocessed} events (~${Math.ceil(unprocessed / 50)} cycles)`
      : '✅ Backlog manageable.',
  ];

  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleGetHealth(): Promise<TextContent[]> {
  const mongoOk = is_database_connected();
  const redisOk = await is_redis_healthy();
  const llmStatus = llmService.getServiceStatus();
  const integrityReport = await MemoryIntegrityService.get_instance().getIntegrityReport();

  return [{
    type: 'text',
    text: [
      '## Health',
      `| Service | Status |`,
      `|---------|--------|`,
      `| MongoDB | ${mongoOk ? '🟢' : '🔴'} |`,
      `| Redis | ${redisOk ? '🟢' : '🔴'} |`,
      `| LLM | ${llmStatus.available ? `🟢 ${llmStatus.provider}` : '🔴'} |`,
      `| Embeddings | ${embeddingService.isReady ? '🟢' : '🔴'} |`,
      '',
      `**Version:** 3.0.0`,
      '',
      '## Memory Integrity',
      `| Metric | Value |`,
      `|--------|-------|`,
      `| Episodic Events (total/orphaned) | ${integrityReport.episodic_events.total}/${integrityReport.episodic_events.orphaned} |`,
      `| Semantic Facts (total/stale/missing emb) | ${integrityReport.semantic_facts.total}/${integrityReport.semantic_facts.stale}/${integrityReport.semantic_facts.missing_embeddings} |`,
      `| Healthy | ${integrityReport.healthy ? '✅' : '❌'} |`,
    ].join('\n'),
  }];
}

export async function handleGetHeartbeatStatus(_args: unknown): Promise<TextContent[]> {
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const db = get_database();

  // Get last 5 heartbeat runs
  const recentRuns = await db.collection('heartbeat_runs')
    .find({})
    .sort({ started_at: -1 })
    .limit(5)
    .toArray();

  // Get heartbeat config
  const config = (await db.collection('heartbeat_config').findOne({}) || {}) as Record<string, any>;

  const lines: string[] = [
    '## Heartbeat Status',
    `**Interval:** ${config.interval_minutes || 25} min`,
    `**Enabled:** ${config.enabled !== false ? '🟢 yes' : '🔴 no'}`,
    `**Tasks:** ${(config.tasks || []).join(', ') || '(none)'}`,
    '',
    `### Recent Runs (${recentRuns.length})`,
  ];

  if (recentRuns.length === 0) lines.push('*No runs recorded.*');
  else recentRuns.forEach((r: any) => {
    const ts = r.started_at ? new Date(r.started_at).toISOString() : '?';
    // The heartbeat writer (adaptive_heartbeat.py) emits its own status
    // vocabulary — "HEARTBEAT_OK"/"completed" mean success, "action_needed"
    // means attention required. Normalize before choosing an icon so healthy
    // runs don't render as ❌ (producer/consumer contract mismatch).
    const status = String(r.status ?? '').toLowerCase();
    const ok = status === 'ok' || status === 'heartbeat_ok' || status === 'completed';
    const alert = status === 'alert' || status === 'action_needed';
    const icon = ok ? '✅' : alert ? '⚠️' : '❌';
    lines.push(`- ${icon} [${ts}] ${r.status} — ${(r.tasks_due || []).join(', ') || 'no tasks'}`);
  });
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Memory Scope Handlers ──────────────────────────────────────────

export async function handleGetMemoryScope(): Promise<TextContent[]> {
  const scope = await getMemoryScope();
  const lines: string[] = [
    '## Memory Scope Settings',
    '',
    `**Mode:** ${scope.mode}`,
    `**Shared ID:** ${scope.shared_id || '(not set)'}`,
    `**Hybrid Visible User IDs:** ${scope.hybrid_visible_user_ids.length > 0 ? scope.hybrid_visible_user_ids.join(', ') : '(none)'}`,
    '',
    '### Mode Descriptions',
    '- **personal**: Memories isolated by user_id (default, backward-compatible)',
    '- **shared**: Communal memory via shared_id — all machines with same shared_id see everything',
    '- **hybrid**: Personal (user_id) + shared (shared_id) + other users (hybrid_visible_user_ids)',
  ];
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleSetMemoryScope(args: unknown): Promise<TextContent[]> {
  // Admin-only operation — reject if KATRA_API_KEY is not configured
  if (!isKatraAuthConfigured()) {
    return [{ type: 'text', text: '⛔ set_memory_scope requires KATRA_API_KEY to be configured. This is an admin-level operation.' }];
  }
  // A configured admin key is not authorization: the CALLER must be trusted
  // (loopback / admin key), not an untrusted client key or safe-default caller.
  if (!getCaller().trusted) {
    return [{ type: 'text', text: '⛔ Not authorized: set_memory_scope requires a trusted caller (operator).' }];
  }
  const input = SetMemoryScopeInput.parse(args);

  // Validate: shared/hybrid mode requires shared_id
  if ((input.mode === 'shared' || input.mode === 'hybrid') && !input.shared_id) {
    const current = await getMemoryScope();
    if (!current.shared_id && !input.shared_id) {
      return [{ type: 'text', text: '\u26a0\ufe0f shared_id is required when mode is "shared" or "hybrid".' }];
    }
  }

  try {
    const db = get_database();

    const updateDoc: Record<string, unknown> = {
      key: 'memory_scope',
      mode: input.mode,
      updated_at: new Date(),
    };

    if (input.shared_id !== undefined) {
      updateDoc.shared_id = input.shared_id;
    }
    if (input.hybrid_visible_user_ids !== undefined) {
      updateDoc.hybrid_visible_user_ids = input.hybrid_visible_user_ids;
    }

    await db.collection('system_settings').updateOne(
      { key: 'memory_scope' },
      { $set: updateDoc },
      { upsert: true }
    );

    // Invalidate cache so next search uses new settings
    invalidateScopeCache();

    const scope = await getMemoryScope();
    const lines: string[] = [
      '\u2705 Memory scope updated.',
      '',
      `**Mode:** ${scope.mode}`,
      `**Shared ID:** ${scope.shared_id || '(not set)'}`,
      `**Hybrid Visible User IDs:** ${scope.hybrid_visible_user_ids.length > 0 ? scope.hybrid_visible_user_ids.join(', ') : '(none)'}`,
    ];
    return [{ type: 'text', text: lines.join('\n') }];
  } catch (e: any) {
    return [{ type: 'text', text: `\u26a0\ufe0f Failed to set memory scope: ${e.message}` }];
  }
}
export async function handleGetLLMConfig(): Promise<TextContent[]> {
  const status = llmService.getServiceStatus();
  const dbConfig = await get_llm_config_from_db();

  const lines: string[] = [
    '## LLM Configuration',
    '',
    `| Field | Value |`,
    `|-------|-------|`,
    `| Provider | ${status.provider} |`,
    `| Model | ${status.model} |`,
    `| Available | ${status.available ? '✅ Yes' : '❌ No'} |`,
    `| Source | ${dbConfig ? 'database' : (status.provider !== 'none' ? 'env vars' : 'not configured')} |`,
  ];

  if (dbConfig) {
    lines.push(`| Base URL | ${dbConfig.base_url} |`);
  }

  lines.push('', `**Providers:** ${status.providers.join(', ') || 'none'}`);

  if (status.provider === 'none') {
    lines.push('', '⚠️ No LLM configured. Semantic extraction, auto-journaling, and summaries are disabled.', '', 'Configure via the `configure_llm` MCP tool or the dashboard at http://localhost:9012/dashboard/');
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleConfigureLLM(args: unknown): Promise<TextContent[]> {
  // Admin-only operation — reject if KATRA_API_KEY is not configured
  if (!isKatraAuthConfigured()) {
    return [{ type: 'text', text: '⛔ configure_llm requires KATRA_API_KEY to be configured. This is an admin-level operation.' }];
  }
  // A configured admin key is not authorization: the CALLER must be trusted.
  if (!getCaller().trusted) {
    return [{ type: 'text', text: '⛔ Not authorized: configure_llm requires a trusted caller (operator).' }];
  }
  const input = ConfigureLLMInput.parse(args);

  // Apply defaults for known providers
  const defaults: Record<string, { base_url: string; model: string }> = {
    deepseek: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
    openai:   { base_url: 'https://api.openai.com/v1',   model: 'gpt-4o' },
    moonshot: { base_url: 'https://api.moonshot.cn/v1',   model: 'moonshot-v1-8k' },
    ollama:   { base_url: 'http://host.docker.internal:11434/v1', model: 'llama3.2' },
  };

  const config = {
    provider: input.provider,
    api_key: input.api_key,
    base_url: input.base_url || defaults[input.provider]?.base_url || '',
    model: input.model || defaults[input.provider]?.model || '',
  };

  if (input.provider !== 'ollama' && !config.api_key) {
    return [{ type: 'text', text: '❌ api_key is required for this provider.' }];
  }

  if (!config.base_url || !config.model) {
    return [{ type: 'text', text: `❌ Could not determine base_url or model for provider "${input.provider}". Please provide base_url and model explicitly.` }];
  }

  // Save to DB
  await save_llm_config_to_db(config);

  // Apply live
  const applied = llmService.apply_config(config);

  if (applied) {
    return [{ type: 'text', text: `✅ LLM configured: ${config.provider} (${config.model}) at ${config.base_url}\n\nValidation is running in the background. Call get_health or get_llm_config to check status.` }];
  } else {
    return [{ type: 'text', text: `❌ Failed to apply LLM config. Check server logs.` }];
  }
}
