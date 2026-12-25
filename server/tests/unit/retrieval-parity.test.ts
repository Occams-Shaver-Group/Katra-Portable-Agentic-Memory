/**
 * Unit tests: retrieval parity (F6.8).
 *
 * `searchMemories` and `vectorSearch` present the SAME semantic-fact hits once
 * they go through the shared kernel ranking module:
 *  - same scope filter (a caller never sees another user's facts);
 *  - same bestCosine + blendedScore ranking;
 *  - same relevance floor (cosine >= MIN_VECTOR_COSINE), so a noise hit below
 *    the floor is returned by neither tool (vectorSearch used to skip the
 *    floor entirely);
 *  - same order, same displayed score, same limit, same trusted-caller scope.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  db: null as any,
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: true }),
  get_client: () => null,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: true }),
  get_client: () => null,
}));

vi.mock('../../src/kernel/embedding/embedding-service.js', () => ({
  embeddingService: {
    isReady: true,
    embeddingDimension: 3,
    encode: vi.fn(async () => [1, 0, 0]),
    fetchWindows: vi.fn(async () => new Map()),
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import {
  bestCosine,
  blendedScore,
  MIN_VECTOR_COSINE,
  RECENCY_FLOOR,
} from '../../src/kernel/embedding/vector-ranking.js';
import {
  searchMemories,
  vectorSearch,
} from '../../src/services/memory/memory-search-service.js';
import { vectorIndexService } from '../../src/services/memory/vector-index-service.js';

const QUERY_VEC = [1, 0, 0];
const QUERY = 'q';
const DAY_MS = 24 * 60 * 60 * 1000;
const VECTOR_HEADING = '### 🔍 Vector (Semantic)';

interface Fixture {
  id: string;
  user_id: string;
  content: string;
  embedding: number[];
  created_at: Date;
  status: string;
}

let now: Date;
let fixtures: Fixture[];
let db: FakeDb;
let searchSpy: ReturnType<typeof vi.spyOn>;

function buildFixtures(): Fixture[] {
  now = new Date();
  return [
    {
      id: 'f-high-fresh',
      user_id: 'alice',
      content: 'alice high fresh fact',
      embedding: [1, 0, 0],
      created_at: now,
      status: 'active',
    },
    {
      id: 'f-high-old',
      user_id: 'alice',
      content: 'alice high old fact',
      embedding: [1, 0, 0],
      created_at: new Date(now.getTime() - 200 * DAY_MS),
      status: 'active',
    },
    {
      id: 'f-mid',
      user_id: 'alice',
      content: 'alice mid fact',
      embedding: [0.5, Math.sqrt(0.75), 0],
      created_at: now,
      status: 'active',
    },
    {
      id: 'f-noise',
      user_id: 'alice',
      content: 'alice noise fact',
      embedding: [0, 1, 0],
      created_at: now,
      status: 'active',
    },
    {
      id: 'f-retracted',
      user_id: 'alice',
      content: 'alice retracted fact',
      embedding: [1, 0, 0],
      created_at: now,
      status: 'retracted',
    },
    {
      id: 'b-high',
      user_id: 'bob',
      content: 'bob high fact',
      embedding: [1, 0, 0],
      created_at: now,
      status: 'active',
    },
  ];
}

function seedDb(fake: FakeDb, docs: Fixture[]): void {
  fake.collection('system_settings').docs.push({
    key: 'memory_scope',
    mode: 'personal',
    shared_id: null,
    hybrid_visible_user_ids: [],
  });
  fake.collection('semantic_facts').docs.push(
    ...docs.map((f) => ({ ...f, _id: f.id })),
  );
}

/** Reference order computed from the fixtures with the kernel ranking module. */
function expectedAliceContents(): string[] {
  return fixtures
    .filter((f) => f.user_id === 'alice' && f.status !== 'retracted')
    .map((f) => {
      const cosine = bestCosine(QUERY_VEC, f.embedding, undefined, 3);
      return { content: f.content, cosine, score: blendedScore(cosine, f.created_at) };
    })
    .filter((r) => r.cosine >= MIN_VECTOR_COSINE)
    .sort((a, b) => b.score - a.score)
    .map((r) => r.content);
}

function parseVectorSearch(text: string): Array<{ content: string; scoreText: string; scorePct: number }> {
  const out: Array<{ content: string; scoreText: string; scorePct: number }> = [];
  for (const line of text.split('\n')) {
    const m = /^- (.+?) \(score: ([\d.]+)%\)$/.exec(line);
    if (m) out.push({ content: m[1], scoreText: m[2], scorePct: Number(m[2]) });
  }
  return out;
}

function parseSearchVectorSection(text: string): Array<{ content: string; score: number; scoreText: string }> {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(VECTOR_HEADING));
  if (start === -1) return [];
  const out: Array<{ content: string; score: number; scoreText: string }> = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('### ')) break;
    const m = /^- (.*) \(score: ([\d.]+)\)$/.exec(lines[i]);
    if (m) out.push({ content: m[1], score: Number(m[2]), scoreText: m[2] });
  }
  return out;
}

async function callBoth(
  args: Record<string, unknown>,
  caller: { user_id: string; trusted: boolean } = { user_id: 'alice', trusted: false },
): Promise<{ vectorText: string; searchText: string }> {
  return runWithCaller(caller, async () => {
    const vector = await vectorSearch(args);
    const search = await searchMemories(args);
    return { vectorText: vector[0].text, searchText: search[0].text };
  });
}

beforeEach(() => {
  db = new FakeDb();
  h.db = db.asDb();
  fixtures = buildFixtures();
  seedDb(db, fixtures);
  searchSpy = vi.spyOn(vectorIndexService, 'search').mockResolvedValue([]);
});

afterEach(() => {
  searchSpy?.mockRestore();
  vi.restoreAllMocks();
});

describe('retrieval parity — search_memories ↔ vector_search (F6.8)', () => {
  it('scope parity: both hide bob, drop retracted, and return every in-scope alice hit', async () => {
    const { vectorText, searchText } = await callBoth({ query: QUERY });

    const vector = parseVectorSearch(vectorText);
    const search = parseSearchVectorSection(searchText);

    const aliceContents = fixtures
      .filter((f) => f.user_id === 'alice' && f.status !== 'retracted' && f.content !== 'alice noise fact')
      .map((f) => f.content)
      .sort();

    for (const surface of [vectorText, searchText]) {
      expect(surface).not.toContain('bob high fact');
      expect(surface).not.toContain('alice retracted fact');
    }
    expect(vector.map((r) => r.content).sort()).toEqual(aliceContents);
    expect(search.map((r) => r.content).sort()).toEqual(aliceContents);
  });

  it('floor parity: a below-MIN_VECTOR_COSINE noise hit appears in neither tool', async () => {
    const { vectorText, searchText } = await callBoth({ query: QUERY });

    expect(vectorText).not.toContain('alice noise fact');
    expect(searchText).not.toContain('alice noise fact');
    expect(parseVectorSearch(vectorText).map((r) => r.content)).not.toContain('alice noise fact');
    expect(parseSearchVectorSection(searchText).map((r) => r.content)).not.toContain('alice noise fact');

    // Structural check on the handler itself: vectorSearch carries the floor.
    const here = dirname(fileURLToPath(import.meta.url));
    const serviceSource = readFileSync(
      join(here, '../../src/services/memory/memory-search-service.ts'),
      'utf8',
    );
    const vectorSearchStart = serviceSource.indexOf('export async function vectorSearch');
    expect(vectorSearchStart).toBeGreaterThan(-1);
    expect(serviceSource.slice(vectorSearchStart)).toContain('MIN_VECTOR_COSINE');
  });

  it('order parity: both surfaces match the kernel reference order', async () => {
    const { vectorText, searchText } = await callBoth({ query: QUERY });

    const expected = expectedAliceContents();
    expect(expected).toHaveLength(3);
    // Sanity: an old but perfectly matching fact keeps its RECENCY_FLOOR share.
    const oldFact = fixtures.find((f) => f.id === 'f-high-old')!;
    expect(blendedScore(bestCosine(QUERY_VEC, oldFact.embedding, undefined, 3), oldFact.created_at))
      .toBeCloseTo(RECENCY_FLOOR, 3);

    const vectorOrder = parseVectorSearch(vectorText).map((r) => r.content);
    const searchOrder = parseSearchVectorSection(searchText).map((r) => r.content);

    expect(vectorOrder).toEqual(expected);
    expect(searchOrder).toEqual(expected);
  });

  it('score parity: vector_search percentages equal blendedScore * 100 for each returned fact', async () => {
    const { vectorText, searchText } = await callBoth({ query: QUERY });

    const vector = parseVectorSearch(vectorText);
    const search = parseSearchVectorSection(searchText);
    expect(vector).toHaveLength(3);
    expect(search).toHaveLength(3);

    for (const hit of vector) {
      const fact = fixtures.find((f) => f.content === hit.content)!;
      expect(fact).toBeDefined();
      const cosine = bestCosine(QUERY_VEC, fact.embedding, undefined, 3);
      const expectedPct = (blendedScore(cosine, fact.created_at) * 100).toFixed(1);
      expect(hit.scoreText).toBe(expectedPct);

      // search_memories shows the same blended score at 2 decimals.
      const searchHit = search.find((r) => r.content === hit.content);
      expect(searchHit).toBeDefined();
      expect(Number(searchHit!.scoreText)).toBeCloseTo(blendedScore(cosine, fact.created_at), 2);
    }
  });

  it('trusted caller parity: explicit user_id reaches bob through both surfaces', async () => {
    const { vectorText, searchText } = await callBoth(
      { query: QUERY, user_id: 'bob' },
      { user_id: 'admin', trusted: true },
    );

    expect(parseVectorSearch(vectorText).map((r) => r.content)).toEqual(['bob high fact']);
    expect(parseSearchVectorSection(searchText).map((r) => r.content)).toEqual(['bob high fact']);
    expect(vectorText).not.toContain('alice high fresh fact');
    expect(searchText).not.toContain('alice high fresh fact');
  });

  it('limit parity: limit 2 yields the same top two, in the same order', async () => {
    const { vectorText, searchText } = await callBoth({ query: QUERY, limit: 2 });

    const expectedTopTwo = expectedAliceContents().slice(0, 2);
    const vector = parseVectorSearch(vectorText).map((r) => r.content);
    const search = parseSearchVectorSection(searchText).map((r) => r.content);

    expect(vector).toHaveLength(2);
    expect(search).toHaveLength(2);
    expect(vector).toEqual(expectedTopTwo);
    expect(search).toEqual(expectedTopTwo);
  });
});
