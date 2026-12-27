/**
 * Security rescan regression tests: EmbeddingService.searchSimilar fails
 * closed when userId is empty unless an explicit scope filter is supplied or
 * a trusted caller explicitly authorizes cross-user admin search.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => ({
  finds: [] as Array<{ collection: string; filter: any }>,
}));

const chain = (items: any[]): any => {
  const cursor: any = {
    sort: () => cursor,
    limit: () => cursor,
    project: () => cursor,
    toArray: async () => items,
  };
  return cursor;
};

import { set_database_provider } from '../../src/kernel/auth/db-provider.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { EmbeddingService } from '../../src/kernel/embedding/embedding-service.js';

const service = EmbeddingService.get_instance();

beforeEach(() => {
  h.finds = [];
  set_database_provider(() => ({
    collection: (collection: string) => ({
      find: (filter: any) => {
        h.finds.push({ collection, filter });
        return chain([]);
      },
    }),
  }) as any);
  vi.spyOn(service as any, 'ensureModel').mockResolvedValue(true);
  vi.spyOn(service as any, 'encode').mockResolvedValue(new Array(384).fill(1));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EmbeddingService.searchSimilar — fail closed on empty user scope', () => {
  it('refuses an unscoped query before loading the model or touching the database', async () => {
    await expect(service.searchSimilar('episodic_events', '', 'query')).rejects.toThrow(
      /refusing unscoped cross-user search/,
    );
    expect(h.finds).toHaveLength(0);
    expect((service as any).ensureModel).not.toHaveBeenCalled();
  });

  it('refuses allowCrossUser for an untrusted caller', async () => {
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        service.searchSimilar('episodic_events', '', 'query', { allowCrossUser: true }),
      ),
    ).rejects.toThrow(/refusing unscoped cross-user search/);
    expect(h.finds).toHaveLength(0);
  });

  it('allows an explicit cross-user search for a trusted caller', async () => {
    await runWithCaller({ user_id: 'katra', trusted: true }, () =>
      service.searchSimilar('episodic_events', '', 'query', { allowCrossUser: true }),
    );
    expect(h.finds).toHaveLength(1);
    expect(h.finds[0].filter).toEqual({ embedding: { $exists: true } });
  });

  it('allows an empty userId when an explicit scope keywordFilter is present', async () => {
    const scope = { $or: [{ user_id: 'alice' }, { shared_id: 'team-x' }] };
    await service.searchSimilar('episodic_events', '', 'query', { keywordFilter: scope });
    expect(h.finds).toHaveLength(1);
    expect(h.finds[0].filter).toEqual({
      $and: [{ embedding: { $exists: true } }, scope],
    });
  });

  it('keeps the user_id predicate together with the keyword filter', async () => {
    await service.searchSimilar('episodic_events', 'alice', 'query', {
      keywordFilter: { content: 'hello' },
    });
    expect(h.finds).toHaveLength(1);
    expect(h.finds[0].filter).toEqual({
      $and: [
        { user_id: 'alice' },
        { embedding: { $exists: true } },
        { content: 'hello' },
      ],
    });
  });
});
