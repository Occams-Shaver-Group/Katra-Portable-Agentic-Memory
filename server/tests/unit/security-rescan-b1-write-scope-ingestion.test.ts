/**
 * Security rescan regression tests — ingestion work limits and write scope:
 *  - untrusted callers cannot select an arbitrary shared_id
 *  - input_text length and batch item count are bounded before LLM extraction
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({
  extractions: [] as Array<Record<string, unknown>>,
  dispatches: [] as Array<Record<string, unknown>>,
}));

function fakeExtractionResult() {
  return {
    entities: [],
    relationships: [],
    events: [],
    semantic_facts: [],
    processing_metadata: {
      input_length: 10,
      extraction_time: 1,
      llm_used: false,
      extraction_method: 'mock',
    },
  };
}

vi.mock('../../src/services/processing/extraction-service.js', () => ({
  extraction_service: {
    extractStructuredData: async (_text: string, context: Record<string, unknown>) => {
      state.extractions.push(context);
      return fakeExtractionResult();
    },
    validateExtraction: async () => ({ valid: true, errors: [], warnings: [] }),
  },
}));

vi.mock('../../src/services/processing/dispatch-service.js', () => ({
  dispatch_service: {
    dispatchToMemory: async (_result: unknown, context: Record<string, unknown>) => {
      state.dispatches.push(context);
      return {
        success: true,
        operations_completed: 0,
        operations_failed: 0,
        errors: [],
        warnings: [],
        results: {
          entities_stored: 0,
          relationships_stored: 0,
          events_stored: 0,
          semantic_facts_stored: 0,
        },
        processing_time: 1,
      };
    },
  },
}));

vi.mock('../../src/services/processing/session-ingestion-service.js', () => ({
  getSessionIngestionService: () => ({
    ingestNewSessions: async () => ({ ingested: 0, skipped: 0, errors: [] }),
    getStatus: () => ({ ingested: 0 }),
    resetState: () => {},
  }),
}));

import {
  MAX_INGESTION_BATCH_ITEMS,
  MAX_INGESTION_INPUT_LENGTH,
  ingest,
  ingestBatch,
  validateIngestion,
} from '../../src/services/orchestration/ingestion-routes-service.js';
import { resolveWriteScope } from '../../src/services/memory/write-scope-policy.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const untrusted = { user_id: 'agent-a', trusted: false };
const trusted = { user_id: 'operator', trusted: true };

beforeEach(() => {
  state.extractions = [];
  state.dispatches = [];
});

describe('write-scope policy — shared_id is trust-gated', () => {
  it('ignores an untrusted caller-supplied shared_id and defaults to my-team', () => {
    expect(
      resolveWriteScope({
        caller: untrusted,
        kind: 'event',
        requested: { shared_id: 'victim-team' },
      }),
    ).toEqual({ user_id: 'agent-a', shared_id: 'my-team' });
  });

  it('honors an explicit shared_id from a trusted caller', () => {
    expect(
      resolveWriteScope({
        caller: trusted,
        kind: 'event',
        requested: { shared_id: 'team-x' },
      }),
    ).toEqual({ user_id: 'operator', shared_id: 'team-x' });
  });
});

describe('ingestion service — work-size limits', () => {
  it('rejects an overlong input_text before extraction', async () => {
    const result = await runWithCaller(untrusted, () =>
      ingest({
        input_text: 'a'.repeat(MAX_INGESTION_INPUT_LENGTH + 1),
        session_id: 'sess-1',
      }),
    );
    expect(result.status).toBe(413);
    expect(result.body.success).toBe(false);
    expect(result.body.error).toContain(String(MAX_INGESTION_INPUT_LENGTH));
    expect(state.extractions).toHaveLength(0);
    expect(state.dispatches).toHaveLength(0);
  });

  it('rejects an overlong input_text on the validate endpoint before extraction', async () => {
    const result = await validateIngestion({
      input_text: 'a'.repeat(MAX_INGESTION_INPUT_LENGTH + 1),
    });
    expect(result.status).toBe(413);
    expect(result.body.success).toBe(false);
    expect(state.extractions).toHaveLength(0);
  });

  it('rejects a batch larger than the maximum item count before extraction', async () => {
    const inputs = Array.from({ length: MAX_INGESTION_BATCH_ITEMS + 1 }, (_, i) => ({
      input_text: 'short input',
      session_id: `sess-${i}`,
    }));
    const result = await runWithCaller(untrusted, () => ingestBatch({ inputs }));
    expect(result.status).toBe(413);
    expect(result.body.success).toBe(false);
    expect(result.body.error).toContain(String(MAX_INGESTION_BATCH_ITEMS));
    expect(state.extractions).toHaveLength(0);
    expect(state.dispatches).toHaveLength(0);
  });

  it('rejects overlong batch items per-item while processing allowed items', async () => {
    const result = await runWithCaller(untrusted, () =>
      ingestBatch({
        inputs: [
          { input_text: 'x'.repeat(MAX_INGESTION_INPUT_LENGTH + 1), session_id: 'sess-long' },
          { input_text: 'short input', session_id: 'sess-ok', shared_id: 'victim-team' },
        ],
      }),
    );
    expect(result.status).toBe(200);
    expect(result.body.summary.total_items).toBe(2);
    expect(result.body.summary.failed_items).toBe(1);
    expect(result.body.summary.successful_items).toBe(1);
    expect(result.body.results[0].success).toBe(false);
    expect(result.body.results[0].error).toContain('maximum length');
    expect(result.body.results[1].success).toBe(true);
    expect(state.extractions).toHaveLength(1);
    expect(state.extractions[0].session_id).toBe('sess-ok');
    // Untrusted item's shared_id is ignored, default applies.
    expect(state.extractions[0].shared_id).toBe('my-team');
  });

  it('still accepts a normal single ingest from an untrusted caller', async () => {
    const result = await runWithCaller(untrusted, () =>
      ingest({
        input_text: 'normal sized input',
        session_id: 'sess-1',
        shared_id: 'victim-team',
      }),
    );
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(state.extractions).toHaveLength(1);
    expect(state.extractions[0].user_id).toBe('agent-a');
    expect(state.extractions[0].shared_id).toBe('my-team');
  });
});
