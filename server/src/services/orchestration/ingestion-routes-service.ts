/**
 * F2.10: ingestion-routes service — handler logic extracted out of
 * `routes/ingestion-routes.ts`.
 *
 * `routes/ingestion-routes.ts` is now a thin Hono adapter: it parses the
 * request body, calls one of the functions below and returns the
 * `{ status, body }` envelope unchanged.
 *
 * Endpoint → service function mapping:
 *
 *   POST /ingest            → ingest(body)
 *   POST /ingest/batch      → ingestBatch(body)
 *   POST /validate          → validateIngestion(body)
 *   GET  /stats             → getIngestionStats()
 *   GET  /health            → getIngestionHealth()
 *   POST /sessions/ingest   → ingestSessions(body)
 *   GET  /sessions/status   → getSessionIngestionStatus()
 *   POST /sessions/reset    → resetSessionIngestion()
 */
import { v4 as uuidv4 } from 'uuid';
import { extraction_service, ExtractionContext, ExtractionResult } from '../processing/extraction-service.js';
import { dispatch_service, DispatchContext } from '../processing/dispatch-service.js';
import { getSessionIngestionService } from '../processing/session-ingestion-service.js';
import { getTenantContext } from '../../database/tenant-context.js';
import { getCaller } from '../../utils/caller-identity.js';
import { resolveWriteScope } from '../memory/write-scope-policy.js';

/** Result envelope returned by every service function (status + response body). */
export interface IngestionRouteResult<T = any> {
  status: number;
  body: T;
}

const reply = <T = any>(body: T, status = 200): IngestionRouteResult<T> => ({ status, body });

/**
 * Hard caps on the work a single ingestion request may trigger. The HTTP body
 * limit and rate limiter bound bytes and request rate, not model work: one
 * request must not fan out into tens of thousands of LLM extractions.
 */
export const MAX_INGESTION_INPUT_LENGTH = 100_000;
export const MAX_INGESTION_BATCH_ITEMS = 100;

function tooLongInput(inputText: string): boolean {
  return inputText.length > MAX_INGESTION_INPUT_LENGTH;
}

/**
 * Main ingestion endpoint - the core of Phase 3
 * POST /ingest
 */
export async function ingest(body: any): Promise<IngestionRouteResult> {
  const startTime = Date.now();
  try {
    // Validate required fields
    if (!body.input_text || typeof body.input_text !== 'string') {
      return reply({
        success: false,
        error: 'input_text is required and must be a string'
      }, 400);
    }

    if (tooLongInput(body.input_text)) {
      return reply({
        success: false,
        error: `input_text exceeds maximum length of ${MAX_INGESTION_INPUT_LENGTH} characters`
      }, 413);
    }

    if (!body.session_id || typeof body.session_id !== 'string') {
      return reply({
        success: false,
        error: 'session_id is required and must be a string'
      }, 400);
    }

    // F1: caller-bound identity enforcement for ingestion writes.
    // Untrusted callers may only ingest for their own user_id; trusted
    // callers (loopback / admin key) may ingest for any user.
    const caller = getCaller();
    const requestedUserId =
      typeof body.user_id === 'string' && body.user_id.trim()
        ? body.user_id.trim()
        : undefined;
    if (!caller.trusted && requestedUserId && requestedUserId !== caller.user_id) {
      return reply({
        success: false,
        error: `Forbidden: caller '${caller.user_id}' may not ingest for user '${requestedUserId}'`
      }, 403);
    }

    // F2: write-scope policy — non-personal writes default to the shared
    // scope ('my-team') unless the caller opts out with `private: true`.
    const scope = resolveWriteScope({
      caller,
      kind: 'event',
      requested: {
        user_id: requestedUserId,
        shared_id: typeof body.shared_id === 'string' ? body.shared_id : undefined,
        private: body.private === true
      }
    });
    const userId = scope.user_id;
    const tenantCtx = getTenantContext();
    // Build extraction context
    const extraction_context: ExtractionContext = {
      session_id: body.session_id,
      user_id: userId,
      shared_id: scope.shared_id ?? undefined,
      timestamp: new Date(),
      conversation_history: body.conversation_history || [],
      current_entities: body.current_entities || [],
      extraction_focus: body.extraction_focus
    };

    console.log(`🔄 Starting ingestion (${Date.now() - startTime}ms): session ${body.session_id}, user ${userId}${scope.shared_id ? ', shared ' + scope.shared_id : ''}`);
    console.log(`📄 Input text length: ${body.input_text.length} characters`);

    // Phase 1: Extract structured data from input with timeout protection
    const extraction_start = Date.now();
    let extraction_result: ExtractionResult;

    try {
      console.log(`⚗️ Starting extraction (${Date.now() - startTime}ms)`);

      // Add timeout wrapper for extraction
      extraction_result = await Promise.race([
        extraction_service.extractStructuredData(body.input_text, extraction_context),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Extraction timeout after 30 seconds')), 30000)
        )
      ]);

      const extraction_time = Date.now() - extraction_start;
      console.log(`✅ Extraction completed (${Date.now() - startTime}ms): ${extraction_result.entities.length} entities, ${extraction_result.relationships.length} relationships, ${extraction_result.events.length} events, ${extraction_result.semantic_facts.length} facts`);
      console.log(`⏱️ Extraction took ${extraction_time}ms`);

      if (extraction_time > 15000) {
        console.warn(`⚠️ Slow extraction detected: ${extraction_time}ms`);
      }

    } catch (extractionError) {
      console.error(`❌ Extraction failed (${Date.now() - startTime}ms):`, extractionError);

      // Return partial success with error details
      return reply({
        success: false,
        error: 'Extraction phase failed',
        details: extractionError instanceof Error ? extractionError.message : 'Unknown extraction error',
        phase: 'extraction',
        processing_time: Date.now() - startTime,
        suggestion: 'Try with shorter input text or check if LLM service is available'
      }, 500);
    }

    // Validate extraction result
    let validation: { valid: boolean; errors: string[]; warnings: string[] } = { valid: true, errors: [], warnings: [] };
    try {
      console.log(`🔍 Validating extraction (${Date.now() - startTime}ms)`);
      validation = await extraction_service.validateExtraction(extraction_result);

      if (!validation.valid) {
        console.warn('⚠️ Extraction validation failed:', validation.errors);
        return reply({
          success: false,
          error: 'Extraction validation failed',
          validation_errors: validation.errors,
          validation_warnings: validation.warnings,
          processing_time: Date.now() - startTime
        }, 400);
      }

      if (validation.warnings && validation.warnings.length > 0) {
        console.warn('⚠️ Extraction validation warnings:', validation.warnings);
      }

    } catch (validationError) {
      console.error(`❌ Validation failed (${Date.now() - startTime}ms):`, validationError);
      validation = { valid: true, errors: [], warnings: ['Validation service failed, proceeding anyway'] };
    }

    // Phase 2: Dispatch to memory stores
    const dispatch_context: DispatchContext = {
      ...extraction_context,
      batch_size: body.batch_size || 10,
      parallel_operations: body.parallel_operations !== false, // Default to true
      rollback_on_error: body.rollback_on_error === true,
      upsert_mode: body.upsert_mode !== false // Default to true
    };

    const dispatch_start = Date.now();
    const dispatch_result = await dispatch_service.dispatchToMemory(
      extraction_result,
      dispatch_context
    );
    const dispatch_time = Date.now() - dispatch_start;

    console.log(`Dispatch completed: ${dispatch_result.operations_completed} operations completed, ${dispatch_result.operations_failed} failed`);
    console.log(`Dispatch took ${dispatch_time}ms`);

    if (dispatch_time > 3000) {
      console.warn(`⚠️ Slow dispatch detected: ${dispatch_time}ms`);
    }

    const total_time = Date.now() - startTime;
    console.log(`Total ingestion time: ${total_time}ms`);

    if (total_time > 10000) {
      console.warn(`⚠️ Very slow ingestion detected: ${total_time}ms`);
    }

    // Build comprehensive response
    const response = {
      success: dispatch_result.success,
      ingestion_id: uuidv4(),
      processing_summary: {
        input_length: body.input_text.length,
        extraction_method: extraction_result.processing_metadata.extraction_method,
        llm_used: extraction_result.processing_metadata.llm_used,
        extraction_time: extraction_result.processing_metadata.extraction_time,
        dispatch_time: dispatch_result.processing_time,
        total_time: extraction_result.processing_metadata.extraction_time + dispatch_result.processing_time
      },
      extraction_results: {
        entities_extracted: extraction_result.entities.length,
        relationships_extracted: extraction_result.relationships.length,
        events_extracted: extraction_result.events.length,
        semantic_facts_extracted: extraction_result.semantic_facts.length
      },
      dispatch_results: {
        entities_stored: dispatch_result.results.entities_stored,
        relationships_stored: dispatch_result.results.relationships_stored,
        events_stored: dispatch_result.results.events_stored,
        semantic_facts_stored: dispatch_result.results.semantic_facts_stored,
        operations_completed: dispatch_result.operations_completed,
        operations_failed: dispatch_result.operations_failed
      },
      validation: {
        valid: validation.valid,
        warnings: validation.warnings
      },
      errors: dispatch_result.errors || [],
      warnings: dispatch_result.warnings || []
    };

    // Log summary
    console.log(`Ingestion ${response.ingestion_id} completed:`, {
      success: response.success,
      extraction_method: response.processing_summary.extraction_method,
      total_time: response.processing_summary.total_time,
      items_stored: dispatch_result.results.entities_stored + dispatch_result.results.relationships_stored + dispatch_result.results.events_stored + dispatch_result.results.semantic_facts_stored
    });

    return reply(response);

  } catch (error) {
    console.error('Ingestion pipeline error:', error);
    return reply({
      success: false,
      error: 'Internal server error during ingestion',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * Batch ingestion endpoint
 * POST /ingest/batch
 */
export async function ingestBatch(body: any): Promise<IngestionRouteResult> {
  try {
    if (!Array.isArray(body.inputs)) {
      return reply({
        success: false,
        error: 'inputs must be an array of ingestion requests'
      }, 400);
    }

    if (body.inputs.length > MAX_INGESTION_BATCH_ITEMS) {
      return reply({
        success: false,
        error: `Batch exceeds maximum of ${MAX_INGESTION_BATCH_ITEMS} items per request`
      }, 413);
    }

    const batch_id = uuidv4();
    const results = [];
    const batch_start_time = Date.now();

    console.log(`Starting batch ingestion ${batch_id} with ${body.inputs.length} items`);

    for (let i = 0; i < body.inputs.length; i++) {
      const input = body.inputs[i];

      try {
        // Validate individual input
        if (!input || typeof input !== 'object' || !input.input_text || !input.session_id) {
          results.push({
            index: i,
            success: false,
            error: 'Missing required fields: input_text, session_id'
          });
          continue;
        }

        if (typeof input.input_text !== 'string') {
          results.push({
            index: i,
            success: false,
            error: 'input_text must be a string'
          });
          continue;
        }

        if (tooLongInput(input.input_text)) {
          results.push({
            index: i,
            success: false,
            error: `input_text exceeds maximum length of ${MAX_INGESTION_INPUT_LENGTH} characters`
          });
          continue;
        }

        // F1: caller-bound identity enforcement per item.
        const caller = getCaller();
        const requestedUserId =
          typeof input.user_id === 'string' && input.user_id.trim()
            ? input.user_id.trim()
            : undefined;
        if (!caller.trusted && requestedUserId && requestedUserId !== caller.user_id) {
          results.push({
            index: i,
            success: false,
            error: `Forbidden: caller '${caller.user_id}' may not ingest for user '${requestedUserId}'`
          });
          continue;
        }

        // F2: write-scope policy per item.
        const scope = resolveWriteScope({
          caller,
          kind: 'event',
          requested: {
            user_id: requestedUserId,
            shared_id: typeof input.shared_id === 'string' ? input.shared_id : undefined,
            private: input.private === true
          }
        });

        // Build contexts
        const extraction_context: ExtractionContext = {
          session_id: input.session_id,
          user_id: scope.user_id,
          shared_id: scope.shared_id ?? undefined,
          timestamp: new Date(),
          conversation_history: input.conversation_history || [],
          current_entities: input.current_entities || [],
          extraction_focus: input.extraction_focus
        };

        // Extract and dispatch
        const extraction_result = await extraction_service.extractStructuredData(
          input.input_text,
          extraction_context
        );

        const dispatch_context: DispatchContext = {
          ...extraction_context,
          batch_size: input.batch_size || 5, // Smaller batches for batch processing
          parallel_operations: input.parallel_operations !== false,
          rollback_on_error: input.rollback_on_error === true,
          upsert_mode: input.upsert_mode !== false
        };

        const dispatch_result = await dispatch_service.dispatchToMemory(
          extraction_result,
          dispatch_context
        );

        results.push({
          index: i,
          success: dispatch_result.success,
          ingestion_id: uuidv4(),
          items_processed: extraction_result.entities.length + extraction_result.relationships.length + extraction_result.events.length + extraction_result.semantic_facts.length,
          items_stored: dispatch_result.results.entities_stored + dispatch_result.results.relationships_stored + dispatch_result.results.events_stored + dispatch_result.results.semantic_facts_stored,
          processing_time: extraction_result.processing_metadata.extraction_time + dispatch_result.processing_time,
          errors: dispatch_result.errors
        });

      } catch (error) {
        results.push({
          index: i,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    }

    const successful_items = results.filter(r => r.success).length;
    const failed_items = results.length - successful_items;
    const total_processing_time = Date.now() - batch_start_time;

    console.log(`Batch ingestion ${batch_id} completed: ${successful_items} successful, ${failed_items} failed, ${total_processing_time}ms total`);

    return reply({
      success: failed_items === 0,
      batch_id,
      summary: {
        total_items: body.inputs.length,
        successful_items,
        failed_items,
        processing_time: total_processing_time
      },
      results
    });

  } catch (error) {
    console.error('Batch ingestion error:', error);
    return reply({
      success: false,
      error: 'Internal server error during batch ingestion',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * Ingestion validation endpoint
 * POST /validate
 */
export async function validateIngestion(body: any): Promise<IngestionRouteResult> {
  try {
    if (!body.input_text || typeof body.input_text !== 'string') {
      return reply({
        success: false,
        error: 'input_text is required and must be a string'
      }, 400);
    }

    if (tooLongInput(body.input_text)) {
      return reply({
        success: false,
        error: `input_text exceeds maximum length of ${MAX_INGESTION_INPUT_LENGTH} characters`
      }, 413);
    }

    // Mock context for validation
    const mock_context: ExtractionContext = {
      session_id: 'validation-session',
      user_id: 'validation-user',
      timestamp: new Date()
    };

    // Run extraction only (no dispatch)
    const extraction_result = await extraction_service.extractStructuredData(
      body.input_text,
      mock_context
    );

    // Validate extraction
    const validation = await extraction_service.validateExtraction(extraction_result);

    return reply({
      success: true,
      extraction_preview: {
        entities_count: extraction_result.entities.length,
        relationships_count: extraction_result.relationships.length,
        events_count: extraction_result.events.length,
        semantic_facts_count: extraction_result.semantic_facts.length,
        extraction_method: extraction_result.processing_metadata.extraction_method,
        processing_time: extraction_result.processing_metadata.extraction_time
      },
      validation: {
        valid: validation.valid,
        errors: validation.errors,
        warnings: validation.warnings
      },
      sample_data: {
        entities: extraction_result.entities.slice(0, 3),
        relationships: extraction_result.relationships.slice(0, 3),
        events: extraction_result.events.slice(0, 2),
        semantic_facts: extraction_result.semantic_facts.slice(0, 3)
      }
    });

  } catch (error) {
    console.error('Ingestion validation error:', error);
    return reply({
      success: false,
      error: 'Internal server error during validation',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * Get ingestion statistics
 * GET /stats
 */
export async function getIngestionStats(): Promise<IngestionRouteResult> {
  try {
    const dispatch_stats = await dispatch_service.getDispatchStats();

    return reply({
      success: true,
      statistics: {
        ...dispatch_stats,
        ingestion_pipeline_version: '3.0',
        features: [
          'llm_extraction',
          'rule_based_fallback',
          'parallel_dispatch',
          'batch_processing',
          'validation',
          'error_handling'
        ]
      }
    });

  } catch (error) {
    console.error('Stats retrieval error:', error);
    return reply({
      success: false,
      error: 'Failed to retrieve ingestion statistics',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * Health check for ingestion pipeline
 * GET /health
 */
export async function getIngestionHealth(): Promise<IngestionRouteResult> {
  try {
    // Test extraction service
    const test_extraction = await extraction_service.extractStructuredData(
      'Test input for health check',
      {
        session_id: 'health-check',
        user_id: 'system',
        timestamp: new Date()
      }
    );

    const health_status = {
      success: true,
      pipeline_status: 'healthy',
      components: {
        extraction_service: test_extraction ? 'operational' : 'degraded',
        dispatch_service: 'operational',
        validation_service: 'operational'
      },
      last_check: new Date().toISOString(),
      version: '3.0'
    };

    return reply(health_status);

  } catch (error) {
    console.error('Ingestion health check failed:', error);
    return reply({
      success: false,
      pipeline_status: 'unhealthy',
      error: error instanceof Error ? error.message : 'Unknown error',
      last_check: new Date().toISOString()
    }, 500);
  }
}

/**
 * Trigger Session session log ingestion
 * POST /sessions/ingest
 */
export async function ingestSessions(body: any): Promise<IngestionRouteResult> {
  try {
    // F1: caller-bound identity — untrusted callers may only ingest their
    // own sessions; trusted callers (loopback / admin key) may name a user.
    const caller = getCaller();
    const requestedUserId =
      typeof body.user_id === 'string' && body.user_id.trim()
        ? body.user_id.trim()
        : undefined;
    if (!caller.trusted && requestedUserId && requestedUserId !== caller.user_id) {
      return reply({
        success: false,
        error: `Forbidden: caller '${caller.user_id}' may not ingest for user '${requestedUserId}'`
      }, 403);
    }
    const userId = caller.trusted && requestedUserId ? requestedUserId : caller.user_id;

    const service = getSessionIngestionService();
    const result = await service.ingestNewSessions(userId);
    return reply({
      success: true,
      result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Session ingestion failed:', error);
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
}

/**
 * Get Session ingestion status
 * GET /sessions/status
 */
export async function getSessionIngestionStatus(): Promise<IngestionRouteResult> {
  try {
    const service = getSessionIngestionService();
    const status = service.getStatus();
    return reply({ success: true, status });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
}

/**
 * Reset ingestion state (for re-ingestion)
 * POST /sessions/reset
 * Global mutation: admin/trusted callers only.
 */
export async function resetSessionIngestion(): Promise<IngestionRouteResult> {
  try {
    if (!getCaller().trusted) {
      return reply({
        success: false,
        error: 'Forbidden: admin or trusted caller required',
      }, 403);
    }
    const service = getSessionIngestionService();
    service.resetState();
    return reply({ success: true, message: 'Ingestion state reset' });
  } catch (error) {
    console.error('Session ingestion reset failed:', error);
    return reply({
      success: false,
      error: 'Internal server error',
    }, 500);
  }
}
