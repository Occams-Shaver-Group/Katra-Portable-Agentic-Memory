/**
 * Unit tests: Orchestration — MCP memory write service (F2.12).
 *
 * Covers the MCP `store_memory` / `retract_memory` handlers and their zod
 * schemas moved out of mcp-server.ts into
 * services/orchestration/mcp-memory-write-service.ts:
 *  - the thin MCP layer keeps the tool registrations and dispatch cases but no
 *    local handler bodies, and the service never reaches back into mcp-server,
 *    routes or composition;
 *  - the input schemas keep their exact shapes and defaults;
 *  - disconnected-database warnings come back before any write;
 *  - semantic upsert, write scope (private / default / personal kind) and the
 *    episodic routing path keep their behaviour and output text;
 *  - retract validation, missing-row and found-row messages are unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ObjectId } from 'mongodb';

const h = vi.hoisted(() => {
  const state: any = {
    connected: false,
    db: null as any,
    idSeq: 1,
    semanticDocs: [] as any[],
    episodicDocs: [] as any[],
    episodicCalls: [] as any[],
    episodicResult: null as any,
    updateLog: [] as Array<{ collection: string; filter: any; update: any; options?: any }>,
    embeddingEncode: vi.fn(async (_text: string) => null as number[] | null),
    embeddingEncodeDoc: vi.fn(async (_text: string) => null as any),
    storeWindows: vi.fn(async (_id: any, _windows: any, _scope: any) => {}),
    classifyAtIngestion: vi.fn(async (_vec: number[], _kind: string, _user: string) => ({
      classification: 'normal',
      zScore: 0,
    })),
    observe: vi.fn(async (_identity: string, _stimulus: any) => ({ enabled: false }) as any),
    getState: vi.fn(async (_identity: string) => ({ enabled: false }) as any),
    shouldPin: vi.fn((_snapshot: any) => ({ pin: false, reason: 'disabled' })),
    signatureFor: vi.fn((_snapshot: any) => ({}) as Record<string, unknown>),
    markPinned: vi.fn((_snapshot: any) => {}),
    pinAffect: vi.fn(async (_key: string, _sig: any, _opts: any) => ({ ok: true })),
    stimulusFromContent: vi.fn((_text: string) => null as any),
    stimulusFromAnomaly: vi.fn((_classification?: string) => null as any),
    computeRetrievalStrength: vi.fn((_kind: string, _now: Date, _last: any, _count: number) => 0.8),
    getConfig: vi.fn((_kind: string) => ({ decayExponent: 0.5 })),
  };
  state.createEvent = vi.fn(async (payload: any) => {
    state.episodicCalls.push(payload);
    return state.episodicResult;
  });
  return state;
});

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.connected,
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    encode: (text: string) => h.embeddingEncode(text),
    encodeDocument: (text: string) => h.embeddingEncodeDoc(text),
    storeWindows: (id: any, windows: any, scope: any) => h.storeWindows(id, windows, scope),
    modelName: 'test-model',
    version: 1,
    isReady: true,
  },
}));

vi.mock('../../src/services/memory/episodic-event-manager.js', () => ({
  getEpisodicEventManager: () => ({
    createEvent: (payload: any) => h.createEvent(payload),
  }),
}));

vi.mock('../../src/services/processing/anomaly-detection-service.js', () => ({
  AnomalyDetectionService: {
    get_instance: () => ({
      classifyAtIngestion: (vec: number[], kind: string, user: string) =>
        h.classifyAtIngestion(vec, kind, user),
    }),
  },
}));

vi.mock('../../src/services/processing/memory-decay-service.js', () => ({
  MemoryDecayService: {
    get_instance: () => ({
      computeRetrievalStrength: (kind: string, now: Date, last: any, count: number) =>
        h.computeRetrievalStrength(kind, now, last, count),
      getConfig: (kind: string) => h.getConfig(kind),
    }),
  },
}));

vi.mock('../../src/services/processing/affect-engine.js', () => ({
  affectEngine: {
    observe: (identity: string, stimulus: any) => h.observe(identity, stimulus),
    getState: (identity: string) => h.getState(identity),
    shouldPin: (snapshot: any) => h.shouldPin(snapshot),
    signatureFor: (snapshot: any) => h.signatureFor(snapshot),
    markPinned: (snapshot: any) => h.markPinned(snapshot),
  },
  stimulusFromContent: (text: string) => h.stimulusFromContent(text),
  stimulusFromAnomaly: (classification?: string) => h.stimulusFromAnomaly(classification),
}));

vi.mock('../../src/services/integration/agmt-affect-client.js', () => ({
  pinAffect: (key: string, sig: any, opts: any) => h.pinAffect(key, sig, opts),
}));

import {
  StoreMemoryInput,
  RetractMemoryInput,
  handleStoreMemory,
  handleRetractMemory,
} from '../../src/services/orchestration/mcp-memory-write-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { stableContentHash } from '../../src/services/infrastructure/content-hash-utils.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-memory-write-service.ts'),
  'utf8',
);

const AGENT_A = { user_id: 'agent-a', trusted: false };

/** Equality filter over the fake collection's docs, including ObjectId `_id`. */
function matchesFilter(doc: any, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '_id') {
      if (doc._id === value) return true;
      if (doc._id && typeof doc._id.equals === 'function') {
        try {
          return doc._id.equals(value);
        } catch {
          return false;
        }
      }
      return String(doc._id) === String(value);
    }
    return doc[key] === value;
  });
}

function makeFakeDb() {
  const clone = (x: any) => JSON.parse(JSON.stringify(x));
  const collection = (name: string) => {
    const docs: any[] =
      name === 'semantic_facts'
        ? h.semanticDocs
        : name === 'episodic_events'
          ? h.episodicDocs
          : [];
    return {
      async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, options?: any) {
        h.updateLog.push({ collection: name, filter, update, options });
        let doc = docs.find((d) => matchesFilter(d, filter));
        if (!doc) {
          if (!options?.upsert) return null;
          doc = { _id: `${name}-${h.idSeq++}`, access_count: 0 };
          for (const [key, value] of Object.entries(filter)) {
            if (value !== null && typeof value === 'object') continue;
            doc[key] = value;
          }
          Object.assign(doc, update.$set ?? {});
          Object.assign(doc, update.$setOnInsert ?? {});
          for (const [key, value] of Object.entries(update.$inc ?? {})) {
            doc[key] = (doc[key] ?? 0) + (value as number);
          }
          docs.push(doc);
          return clone(doc);
        }
        Object.assign(doc, update.$set ?? {});
        for (const [key, value] of Object.entries(update.$inc ?? {})) {
          doc[key] = (doc[key] ?? 0) + (value as number);
        }
        return clone(doc);
      },
      async updateOne(filter: Record<string, any>, update: Record<string, any>, options?: any) {
        h.updateLog.push({ collection: name, filter, update, options });
        const doc = docs.find((d) => matchesFilter(d, filter));
        if (doc) Object.assign(doc, update.$set ?? {});
        return { acknowledged: true, matchedCount: doc ? 1 : 0 };
      },
    };
  };
  return { collection };
}

beforeEach(() => {
  h.connected = true;
  h.idSeq = 1;
  h.semanticDocs.length = 0;
  h.episodicDocs.length = 0;
  h.episodicCalls.length = 0;
  h.episodicResult = { event: { id: 'evt-1' }, action_taken: 'created', was_duplicate: false };
  h.updateLog.length = 0;
  h.db = makeFakeDb();
  vi.clearAllMocks();
  h.embeddingEncode.mockResolvedValue(null);
  h.embeddingEncodeDoc.mockResolvedValue(null);
  h.classifyAtIngestion.mockResolvedValue({ classification: 'normal', zScore: 0 });
  h.stimulusFromContent.mockReturnValue(null);
  h.stimulusFromAnomaly.mockReturnValue(null);
  h.getState.mockResolvedValue({ enabled: false });
  h.observe.mockResolvedValue({ enabled: false });
  h.shouldPin.mockReturnValue({ pin: false, reason: 'disabled' });
  h.computeRetrievalStrength.mockReturnValue(0.8);
  h.getConfig.mockReturnValue({ decayExponent: 0.5 });
});

describe('source assertions — orchestration service owns the write handlers', () => {
  it('mcp-server.ts no longer defines either handler', () => {
    expect(mcpServerSource).not.toContain('async function handleStoreMemory');
    expect(mcpServerSource).not.toContain('async function handleRetractMemory');
  });

  it('mcp-server.ts imports the service and keeps the tool registrations and dispatch cases', () => {
    expect(mcpServerSource).toContain('services/orchestration/mcp-memory-write-service.js');
    expect(mcpServerSource).toContain("name: 'store_memory'");
    expect(mcpServerSource).toContain("name: 'retract_memory'");
    expect(mcpServerSource).toContain('zodToJsonSchema(StoreMemoryInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(RetractMemoryInput)');
    expect(mcpServerSource).toContain(
      "case 'store_memory': result = await handleStoreMemory(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'retract_memory': result = await handleRetractMemory(args); break;",
    );
  });

  it('the service defines both handlers and exports both input schemas', () => {
    expect(serviceSource).toContain(
      'export async function handleStoreMemory(args: unknown): Promise<TextContent[]> {',
    );
    expect(serviceSource).toContain(
      'export async function handleRetractMemory(args: unknown): Promise<TextContent[]> {',
    );
    expect(serviceSource).toContain('export const StoreMemoryInput = z.object({');
    expect(serviceSource).toContain('export const RetractMemoryInput = z.object({');
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('input schemas — shapes and defaults preserved', () => {
  it('StoreMemoryInput defaults category to general and confidence to 0.8', () => {
    expect(StoreMemoryInput.parse({ content: 'x' })).toEqual({
      content: 'x',
      category: 'general',
      confidence: 0.8,
    });
    expect(() => StoreMemoryInput.parse({ content: '' })).toThrow();
    expect(() =>
      StoreMemoryInput.parse({ content: 'x', category: 'not-a-category' }),
    ).toThrow();
    expect(() => StoreMemoryInput.parse({ content: 'x', confidence: 1.5 })).toThrow();
  });

  it('RetractMemoryInput requires memory_id and reason', () => {
    expect(() => RetractMemoryInput.parse({ memory_id: '', reason: 'dup' })).toThrow();
    expect(() => RetractMemoryInput.parse({ memory_id: 'abc', reason: '' })).toThrow();
    expect(() => RetractMemoryInput.parse({ memory_id: 'abc' })).toThrow();
    expect(RetractMemoryInput.parse({ memory_id: 'abc', reason: 'dup' })).toEqual({
      memory_id: 'abc',
      reason: 'dup',
    });
  });
});

describe('database-not-connected path', () => {
  beforeEach(() => {
    h.connected = false;
  });

  it('storeMemory warns before touching the database', async () => {
    const result = await handleStoreMemory({ content: 'anything' });
    expect(result).toEqual([
      { type: 'text', text: '⚠️ MongoDB is not connected. Cannot store memory.' },
    ]);
    expect(h.updateLog).toEqual([]);
  });

  it('retractMemory warns before validating the ObjectId or touching the database', async () => {
    const result = await handleRetractMemory({ memory_id: 'not-an-objectid', reason: 'dup' });
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB is not connected.' }]);
    expect(h.updateLog).toEqual([]);
  });
});

describe('semantic store path', () => {
  it('upserts a fact and returns the confirmation with ID, category, confidence and dedup hash', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({
        content: 'Docker strategy',
        category: 'fact',
        confidence: 0.9,
        source: 'test',
        tags: ['ops'],
      }),
    );
    const text = result[0].text;
    const hash = stableContentHash('agent-a', 'Docker strategy');
    expect(text).toContain('✅ Memory stored.');
    expect(text).toContain('**ID:** `semantic_facts-1`');
    expect(text).toContain('**Category:** fact');
    expect(text).toContain('**Confidence:** 90%');
    expect(text).toContain(`**Dedup hash:** \`${hash}\``);
    expect(text).toContain('**Shared ID:** `my-team`');

    expect(h.semanticDocs).toHaveLength(1);
    expect(h.semanticDocs[0]).toMatchObject({
      user_id: 'agent-a',
      content: 'Docker strategy',
      content_hash: hash,
      category: 'fact',
      confidence: 0.9,
      source: 'test',
      tags: ['ops'],
      shared_id: 'my-team',
      access_count: 1,
    });
    const upsert = h.updateLog.find((e) => e.collection === 'semantic_facts')!;
    expect(upsert.options).toEqual({ upsert: true, returnDocument: 'after' });
    expect(upsert.filter).toEqual({ content_hash: hash });
  });

  it('re-storing the same content upserts the existing row and marks it (upserted)', async () => {
    await runWithCaller(AGENT_A, () =>
      handleStoreMemory({ content: 'Docker strategy', category: 'fact' }),
    );
    const second = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({ content: 'Docker strategy', category: 'fact' }),
    );
    expect(h.semanticDocs).toHaveLength(1);
    expect(h.semanticDocs[0].access_count).toBe(2);
    expect(second[0].text).toContain('✅ Memory stored.');
    expect(second[0].text).toContain('(upserted)');
  });
});

describe('write scope policy', () => {
  it('private: true stores with no shared_id', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({ content: 'private fact', category: 'fact', private: true }),
    );
    expect(result[0].text).not.toContain('Shared ID');
    expect(h.semanticDocs).toHaveLength(1);
    expect('shared_id' in h.semanticDocs[0]).toBe(false);
  });

  it('default scope stores shared_id my-team and pins an untrusted caller to their own identity', async () => {
    await runWithCaller(AGENT_A, () =>
      handleStoreMemory({ content: 'team fact', category: 'fact', user_id: 'agent-b' }),
    );
    expect(h.semanticDocs[0].user_id).toBe('agent-a');
    expect(h.semanticDocs[0].shared_id).toBe('my-team');
  });

  it('category insight is always private even when a shared_id is requested', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({
        content: 'an insight',
        category: 'insight',
        shared_id: 'other-team',
      }),
    );
    expect(result[0].text).not.toContain('Shared ID');
    expect(h.semanticDocs).toHaveLength(1);
    expect(h.semanticDocs[0].category).toBe('insight');
    expect('shared_id' in h.semanticDocs[0]).toBe(false);
  });
});

describe('episodic store path', () => {
  it('routes category event through the episodic event manager and never writes semantic_facts', async () => {
    h.embeddingEncode.mockResolvedValue([0.1, 0.2]);
    h.classifyAtIngestion.mockResolvedValue({ classification: 'normal', zScore: 0.25 });
    const result = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({
        content: 'deploy happened',
        category: 'event',
        session_id: 'sess-1',
        tags: ['deploy'],
      }),
    );
    const text = result[0].text;
    expect(text).toContain('✅ Episodic memory stored.');
    expect(text).toContain('**Event ID:** `evt-1`');
    expect(text).toContain('**Session:** `sess-1`');
    expect(text).toContain('**Action:** created');
    expect(text).toContain('**User:** `agent-a`');
    expect(text).toContain('**Shared ID:** `my-team`');

    expect(h.episodicCalls).toEqual([
      {
        user_id: 'agent-a',
        shared_id: 'my-team',
        session_id: 'sess-1',
        event_type: 'conversation',
        content: {
          role: 'user',
          message: 'deploy happened',
          source: 'mcp_store',
          tags: ['deploy'],
        },
        metadata: {
          source: 'mcp_store',
          processed: false,
          tags: ['deploy'],
          origin: 'store_memory',
        },
      },
    ]);
    expect(h.semanticDocs).toEqual([]);
    expect(h.updateLog.filter((e) => e.collection === 'semantic_facts')).toEqual([]);

    const episodicUpdate = h.updateLog.find((e) => e.collection === 'episodic_events');
    expect(episodicUpdate).toBeDefined();
    expect(episodicUpdate!.filter).toEqual({ id: 'evt-1' });
    expect(episodicUpdate!.update.$set).toMatchObject({
      embedding: [0.1, 0.2],
      embedding_model: 'test-model',
      embedding_version: 1,
      retrieval_strength: 0.8,
      access_count: 0,
      decay_exponent: 0.5,
      anomaly_z_score: 0.25,
      anomaly_classification: 'normal',
    });
  });

  it('shows the dedup note for a duplicate episodic event', async () => {
    h.episodicResult = {
      event: { id: 'evt-1' },
      action_taken: 'duplicate',
      was_duplicate: true,
      duplicate_of: 'evt-0',
    };
    const result = await runWithCaller(AGENT_A, () =>
      handleStoreMemory({ content: 'repeat event', category: 'event', session_id: 'sess-1' }),
    );
    expect(result[0].text).toContain('✅ Episodic memory stored.');
    expect(result[0].text).toContain('**Dedup:** duplicate (existing event `evt-0`)');
    expect(h.semanticDocs).toEqual([]);
  });
});

describe('retract path', () => {
  it('rejects an invalid memory_id format', async () => {
    const result = await handleRetractMemory({ memory_id: 'not-an-objectid', reason: 'dup' });
    expect(result).toEqual([
      {
        type: 'text',
        text: '❌ Invalid memory_id format: "not-an-objectid". Must be a valid MongoDB ObjectId.',
      },
    ]);
  });

  it('reports a missing row without mutating anything', async () => {
    const hex = new ObjectId().toHexString();
    const result = await handleRetractMemory({ memory_id: hex, reason: 'dup' });
    expect(result).toEqual([
      { type: 'text', text: `❌ No memory found with ID: \`${hex}\`` },
    ]);
    expect(h.semanticDocs).toEqual([]);
  });

  it('marks a found memory retracted and reports reason and superseded note', async () => {
    const oid = new ObjectId();
    h.semanticDocs.push({ _id: oid, content: 'old fact', status: 'active', user_id: 'agent-a' });
    const result = await runWithCaller(AGENT_A, () =>
      handleRetractMemory({
        memory_id: oid.toHexString(),
        reason: 'superseded',
        superseded_by_id: 'replacement-id',
      }),
    );
    const text = result[0].text;
    expect(text).toContain('✅ Memory retracted.');
    expect(text).toContain(`**ID:** \`${oid.toHexString()}\``);
    expect(text).toContain('**Reason:** superseded');
    expect(text).toContain('**Superseded by:** `replacement-id`');
    expect(text).toContain('**Content:** old fact');
    expect(h.semanticDocs[0]).toMatchObject({
      status: 'retracted',
      retracted_reason: 'superseded',
      superseded_by: 'replacement-id',
    });
    expect(h.semanticDocs[0].retracted_at).toBeInstanceOf(Date);
  });

  it('omits the superseded note when no replacement id is given', async () => {
    const oid = new ObjectId();
    h.semanticDocs.push({ _id: oid, content: 'stale fact', status: 'active', user_id: 'agent-a' });
    const result = await runWithCaller(AGENT_A, () =>
      handleRetractMemory({
        memory_id: oid.toHexString(),
        reason: 'wrong',
      }),
    );
    expect(result[0].text).toContain('✅ Memory retracted.');
    expect(result[0].text).not.toContain('Superseded by');
    expect(h.semanticDocs[0].status).toBe('retracted');
    expect(h.semanticDocs[0].superseded_by).toBeUndefined();
  });

  it('denies an untrusted caller retracting another user memory', async () => {
    const oid = new ObjectId();
    h.semanticDocs.push({ _id: oid, content: 'bob secret', status: 'active', user_id: 'agent-b' });

    const result = await runWithCaller(AGENT_A, () =>
      handleRetractMemory({ memory_id: oid.toHexString(), reason: 'malicious' }),
    );

    expect(result[0].text).toContain('No memory found');
    expect(h.semanticDocs[0].status).toBe('active');
    expect(h.semanticDocs[0]).not.toHaveProperty('retracted_reason');
  });

  it('allows a trusted caller to retract any memory', async () => {
    const oid = new ObjectId();
    h.semanticDocs.push({ _id: oid, content: 'bob secret', status: 'active', user_id: 'agent-b' });

    const result = await runWithCaller({ user_id: 'operator', trusted: true }, () =>
      handleRetractMemory({ memory_id: oid.toHexString(), reason: 'operator cleanup' }),
    );

    expect(result[0].text).toContain('✅ Memory retracted.');
    expect(h.semanticDocs[0].status).toBe('retracted');
  });
});
