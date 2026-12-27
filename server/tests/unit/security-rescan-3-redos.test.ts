/**
 * Security rescan regression tests — ReDoS hardening:
 *  - hostile .gitignore/.katraignore globs (chained `**`, malformed `[...]`,
 *    overlong/over-wildcarded lines) must neither hang nor throw the scanner
 *  - entity fuzzy matching must not build chained `.*` regexes and must bound
 *    entity text, term count/length, and context terms
 */
import { afterAll, beforeAll, describe, expect, it, vi, beforeEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanCodebase } from '../../src/services/code-graph/codebase-scanner.js';

const state = vi.hoisted(() => ({
  filters: [] as any[],
  upserts: [] as any[],
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: () => ({
      find: (filter: any) => {
        state.filters.push(filter);
        const cursor: any = {
          limit: () => cursor,
          toArray: async () => [],
        };
        return cursor;
      },
      findOne: async () => null,
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/services/memory/memory-manager.js', () => ({
  MemoryManager: {
    get_instance: () => ({
      upsert_node: async (node: any) => {
        state.upserts.push(node);
      },
      find: async () => [],
      find_one: async () => null,
    }),
  },
}));

import { entityResolver } from '../../src/services/memory/entity-resolver.js';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'katra-redos-'));
  await mkdir(join(root, '.git'), { recursive: true });
  await writeFile(
    join(root, '.gitignore'),
    [
      // Valid patterns must keep working.
      'ignored.ts',
      // Hostile: chained `**` groups (6 wildcard tokens — within the cap, must
      // be matched with the linear-time matcher instead of a backtracking regex).
      '**a**a**a**a**a**a**b',
      // Malformed character class range — must not throw.
      '[z-a]',
      // Too many wildcards — dropped.
      '*a*a*a*a*a*a*a*a*a*b',
      // Overlong pattern — dropped.
      'x'.repeat(600),
    ].join('\n'),
  );
  await writeFile(join(root, 'safe.ts'), 'export const safe = 1;\n');
  await writeFile(join(root, 'ignored.ts'), 'export const hidden = 1;\n');
  // A long all-`a` name that never matches the hostile `**a...**b` pattern;
  // with the old regex translation this backtracks super-linearly.
  await writeFile(join(root, `${'a'.repeat(80)}.ts`), 'export const x = 1;\n');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  state.filters = [];
  state.upserts = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('scanner ignore patterns — ReDoS and malformed class hardening', () => {
  it('handles hostile globs without hanging or throwing and keeps normal ignore rules', async () => {
    const started = Date.now();
    const files = await scanCodebase(root);
    const elapsed = Date.now() - started;

    const relPaths = files.map((f) => f.relPath);
    expect(relPaths).toContain('safe.ts');
    expect(relPaths).not.toContain('ignored.ts');
    expect(elapsed).toBeLessThan(2000);
  }, 10000);
});

describe('entity resolver — bounded/linear fuzzy patterns', () => {
  it('bounds entity text and produces an alternation (no chained `.*`) for repeated tokens', async () => {
    const repeated = Array(20).fill('alpha').join(' ');
    const started = Date.now();
    await entityResolver.resolveEntity({
      userId: 'alice',
      entityText: repeated,
    });
    expect(Date.now() - started).toBeLessThan(1000);

    const nameRegexes = state.filters
      .map((f) => f?.['properties.name']?.$regex)
      .filter((r): r is string => typeof r === 'string');
    expect(nameRegexes.length).toBeGreaterThanOrEqual(2);
    const [exactPattern, fuzzyPattern] = nameRegexes;
    expect(exactPattern.length).toBeLessThanOrEqual(202);
    expect(fuzzyPattern).not.toContain('.*');
    expect(fuzzyPattern).toBe('alpha');

    const aliasRegex = state.filters.find(
      (f) => f?.['properties.aliases']?.$elemMatch?.$regex,
    )?.['properties.aliases'].$elemMatch.$regex as string;
    expect(aliasRegex.length).toBeLessThanOrEqual(200);
  });

  it('bounds huge entity input and context terms', async () => {
    const hugeEntity = `${'meta '.repeat(20000)}entity`;
    const contextTerms = Array.from(
      { length: 50 },
      (_, i) => `ctx${i}` + 'q'.repeat(500),
    );
    const started = Date.now();
    await entityResolver.resolveEntity({
      userId: 'alice',
      entityText: hugeEntity,
      contextTerms,
    });
    expect(Date.now() - started).toBeLessThan(1000);

    for (const f of state.filters) {
      const regex = f?.['properties.name']?.$regex;
      if (typeof regex === 'string') {
        expect(regex.length).toBeLessThanOrEqual(202);
        expect(regex).not.toMatch(/\.\*.*\.\*/);
      }
      const elemRegex = f?.['properties.aliases']?.$elemMatch?.$regex;
      if (typeof elemRegex === 'string') {
        expect(elemRegex.length).toBeLessThanOrEqual(200);
        expect(elemRegex).not.toMatch(/\.\*.*\.\*/);
      }
    }

    const descriptionPattern = state.filters.find(
      (f) => typeof f?.['properties.description']?.$regex === 'string',
    )?.['properties.description'].$regex as string;
    expect(descriptionPattern.length).toBeLessThanOrEqual(1009);
    expect(descriptionPattern.split('|')).toHaveLength(10);
    expect(descriptionPattern).not.toMatch(/\.\*.*\.\*/);
    expect(state.upserts).toHaveLength(1);
  });
});
