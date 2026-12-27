/**
 * Composition root — idempotent kernel bootstrap (F1.6).
 *
 * Owns the boot order shared by the REST entrypoint and the MCP/stdio
 * entrypoint: MongoDB connection (which runs the kernel migrations), API keys
 * and client keys, memory-scope pinning, agent identity, Redis, DB-held LLM
 * config, embedding warm-up, and the mission-cognition index provider.
 *
 * Boot order note (index providers): `runDatabaseMigrations` runs inside
 * `connect_to_mongodb`, and it is the kernel migration runner that invokes
 * registered index providers. The mission-cognition provider is therefore
 * registered BEFORE the connection is opened, so the migration run invokes it
 * exactly once when cognitive control is enabled and zero times when off.
 * A second `bootstrapKernel()` call returns the cached result without
 * reconnecting or re-registering anything.
 */
import { connect_to_mongodb, is_database_connected } from '../kernel/platform/connection.js';
import { runWithSystemDb } from '../kernel/tenant/tenant-context.js';
import { get_redis_client } from '../kernel/platform/redis-connection.js';
import { ensureApiKeys, ensureClientKeys, logGeneratedKeys } from '../kernel/auth/api-key-manager.js';
import { getAgentIdentityName } from '../services/infrastructure/agent-identity.js';
import { ensureMemoryScopePrivateVisibleIds } from '../services/memory/write-scope-policy.js';
import { get_llm_config_from_db, llmService } from '../services/infrastructure/llm-service.js';
import { embeddingService } from '../services/infrastructure/embedding-service.js';
import { registerMissionCognitionIndexProvider } from '../services/mission-cognition/index-registration.js';
import { registerKnowledgeGraphDataMigration } from '../services/memory/knowledge-graph-migration.js';
import { registerScopeDataMigration } from '../services/memory/scope-data-migration.js';
import { registerLegacyMissionDataMigration } from '../services/mission-cognition/legacy-mission-migration.js';
import { registerSalienceDataMigration } from '../services/processing/salience-data-migration.js';
import { registerMemoryPorts } from './adapters/memory-ports.js';
import { registerConsolidationConsumers } from './adapters/consolidation-consumers.js';

export interface BootstrapOptions {
  /**
   * MongoDB connection attempts (the REST entrypoint retried 5x for the Pi5
   * cold-start race). Default 1.
   */
  mongoRetries?: number;
  /** Base retry delay multiplier in ms. Default 2000. */
  retryDelayMs?: number;
  /** Initialize Redis (non-fatal). Default true. */
  initRedis?: boolean;
  /** Pre-warm the embedding model. Default true. */
  warmupEmbeddings?: boolean;
}

export interface KernelBootstrapResult {
  mongoConnected: boolean;
  identityName: string;
  keysGenerated: boolean;
  redisConnected: boolean;
  llmConfigApplied: boolean;
  embeddingsReady: boolean;
  missionCognitionIndexProviderRegistered: boolean;
}

let bootstrapResult: KernelBootstrapResult | null = null;
let bootstrapInFlight: Promise<KernelBootstrapResult> | null = null;

async function runBootstrap(options: BootstrapOptions): Promise<KernelBootstrapResult> {
  // Wire Memory Access ports to their real block implementations (idempotent).
  registerMemoryPorts();

  // Register the consolidation output bus consumers (idempotent).
  await registerConsolidationConsumers();

  // Register index providers BEFORE connecting: connect_to_mongodb runs
  // runDatabaseMigrations, which invokes every registered provider once.
  const missionCognitionIndexProviderRegistered = registerMissionCognitionIndexProvider();

  // Register the knowledge-graph backfill data migration BEFORE connecting:
  // connect_to_mongodb runs runDatabaseMigrations, which invokes the data
  // migration runner once the database is up.
  registerKnowledgeGraphDataMigration();
  registerScopeDataMigration();
  registerLegacyMissionDataMigration();
  registerSalienceDataMigration();

  // 1. MongoDB connection (migrations run inside connect_to_mongodb).
  const maxRetries = Math.max(1, options.mongoRetries ?? 1);
  const retryDelayMs = options.retryDelayMs ?? 2000;
  let mongoConnected = false;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await connect_to_mongodb();
    } catch (error) {
      console.warn(
        `  ⚠️ MongoDB connection error (attempt ${attempt}/${maxRetries}):`,
        error instanceof Error ? error.message : error,
      );
    }
    if (is_database_connected()) {
      mongoConnected = true;
      break;
    }
    if (attempt < maxRetries) {
      const delay = attempt * retryDelayMs;
      console.log(`  MongoDB not ready (attempt ${attempt}/${maxRetries}), retrying in ${delay / 1000}s...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  // 2. API keys, client keys and the memory-scope pin.
  let keysGenerated = false;
  try {
    const { mcpApiKey, katraApiKey, generated } = await ensureApiKeys();
    keysGenerated = generated;
    if (mcpApiKey) process.env.MCP_API_KEY = mcpApiKey;
    if (katraApiKey) process.env.KATRA_API_KEY = katraApiKey;
    if (generated) {
      logGeneratedKeys(mcpApiKey, katraApiKey);
    }
  } catch (error) {
    console.warn('  ⚠️ ensureApiKeys failed:', error instanceof Error ? error.message : error);
  }
  try {
    await ensureClientKeys();
  } catch (error) {
    console.warn('  ⚠️ ensureClientKeys failed:', error instanceof Error ? error.message : error);
  }
  try {
    await ensureMemoryScopePrivateVisibleIds();
  } catch (error) {
    console.warn(
      '  ⚠️ ensureMemoryScopePrivateVisibleIds failed:',
      error instanceof Error ? error.message : error,
    );
  }

  // 3. Agent identity name.
  let identityName = 'Katra';
  try {
    identityName = await getAgentIdentityName();
  } catch {
    /* fall back to the default name */
  }

  // 4. Redis (non-blocking — services degrade gracefully).
  let redisConnected = false;
  if (options.initRedis !== false) {
    console.log('  Redis: connecting...');
    try {
      const redis = await get_redis_client();
      redisConnected = !!redis;
    } catch {
      redisConnected = false;
    }
    console.log(`  Redis: ${redisConnected ? '✅ connected' : '⚠️ unavailable (caching limited)'}`);
  }

  // 5. DB LLM config (overrides env vars if present).
  let llmConfigApplied = false;
  console.log(`  LLM: ${llmService.isServiceAvailable() ? '✅ available' : '⏳ initializing...'}`);
  try {
    const dbLLMConfig = await get_llm_config_from_db();
    if (dbLLMConfig) {
      console.log('  LLM: config found in database, applying...');
      llmService.apply_config(dbLLMConfig);
      llmConfigApplied = true;
    }
  } catch (error) {
    console.warn('  ⚠️ Failed to load LLM config from database:', error instanceof Error ? error.message : error);
  }

  // 6. Embedding warm-up (lazy load the ONNX model).
  let embeddingsReady = false;
  if (options.warmupEmbeddings !== false) {
    try {
      const vec = await embeddingService.encode('Embedding model warmup — initializing vector search');
      embeddingsReady = !!(vec && embeddingService.isReady);
    } catch {
      embeddingsReady = false;
    }
    console.log(
      `  Embeddings: ${embeddingsReady ? '✅ available' : '⚠️ unavailable (keyword search only)'}`,
    );
  }

  return {
    mongoConnected,
    identityName,
    keysGenerated,
    redisConnected,
    llmConfigApplied,
    embeddingsReady,
    missionCognitionIndexProviderRegistered,
  };
}

/**
 * Run the shared kernel boot once. Safe to call concurrently and repeatedly:
 * the first call performs the work, every other call shares/returns its result
 * without double-connecting or re-registering index providers.
 */
export async function bootstrapKernel(options: BootstrapOptions = {}): Promise<KernelBootstrapResult> {
  if (bootstrapResult) return bootstrapResult;
  if (bootstrapInFlight) return bootstrapInFlight;

  // Kernel boot performs explicit system-level database access (migrations,
  // API/client key provisioning, identity and LLM config) with no tenant
  // context, so run it inside the system-database scope.
  bootstrapInFlight = runWithSystemDb(() => runBootstrap(options))
    .then((result) => {
      bootstrapResult = result;
      return result;
    })
    .finally(() => {
      bootstrapInFlight = null;
    });

  return bootstrapInFlight;
}

/** Test helper: clear the cached bootstrap result. */
export function resetBootstrapStateForTests(): void {
  bootstrapResult = null;
  bootstrapInFlight = null;
}
