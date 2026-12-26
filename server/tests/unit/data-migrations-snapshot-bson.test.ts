/**
 * Regression: migration snapshots must preserve BSON types (F6.1 / Phase 7 fix).
 *
 * Found in the real-data migration rehearsal on thebrick (2026-12-26):
 * `structuredClone(doc)` in the snapshot store stripped the ObjectId prototype,
 * so the restored document carried a plain-object `_id` and, on the re-apply
 * after a reverse, every snapshot id collapsed to
 * `scope-data-backfill:knowledge_relationships:[object Object]` (first capture
 * wins → only 1 of 7 originals captured). The snapshot now stores an EJSON
 * round-trip clone (`BSON.EJSON.parse(BSON.EJSON.stringify(doc))`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ObjectId } from 'mongodb';
import {
  registerDataMigration,
  clearRegisteredDataMigrations,
  runRegisteredDataMigrations,
  reverseRegisteredDataMigration,
} from '../../src/kernel/bootstrap/data-migrations.js';

function idEquals(a: any, b: any): boolean {
  if (a === b) return true;
  if (a && b && typeof a.equals === 'function') return a.equals(b);
  if (b && a && typeof b.equals === 'function') return b.equals(a);
  return false;
}

class MemColl {
  docs: any[] = [];

  private match(doc: any, filter: Record<string, any>): boolean {
    return Object.entries(filter).every(([k, v]) => idEquals(doc[k], v));
  }

  async findOne(filter: Record<string, any>) {
    return this.docs.find((d) => this.match(d, filter)) ?? null;
  }

  find(filter: Record<string, any>) {
    return {
      toArray: async () => this.docs.filter((d) => this.match(d, filter)),
    };
  }

  async insertOne(doc: any) {
    this.docs.push(doc);
    return { acknowledged: true, insertedId: doc._id };
  }

  async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
    const existing = this.docs.find((d) => this.match(d, filter));
    if (!existing && opts?.upsert) {
      const fresh: any = {};
      for (const [k, v] of Object.entries(filter)) {
        if (typeof v !== 'object' || v instanceof ObjectId) fresh[k] = v;
      }
      Object.assign(fresh, update.$set ?? {});
      this.docs.push(fresh);
      return { acknowledged: true, matchedCount: 0, upsertedId: fresh._id };
    }
    if (!existing) return { acknowledged: true, matchedCount: 0 };
    Object.assign(existing, update.$set ?? {});
    return { acknowledged: true, matchedCount: 1 };
  }

  async deleteOne(filter: Record<string, any>) {
    const i = this.docs.findIndex((d) => this.match(d, filter));
    if (i < 0) return { acknowledged: true, deletedCount: 0 };
    this.docs.splice(i, 1);
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(filter: Record<string, any>) {
    const before = this.docs.length;
    this.docs = this.docs.filter((d) => !this.match(d, filter));
    return { acknowledged: true, deletedCount: before - this.docs.length };
  }
}

class MemDb {
  colls = new Map<string, MemColl>();
  collection(name: string): MemColl {
    if (!this.colls.has(name)) this.colls.set(name, new MemColl());
    return this.colls.get(name)!;
  }
  asDb(): any {
    return this;
  }
}

const MIGRATION_ID = 'objid-snapshot-test';

describe('data-migration snapshots preserve ObjectId _ids (apply → reverse → re-apply)', () => {
  beforeEach(() => clearRegisteredDataMigrations());
  afterEach(() => clearRegisteredDataMigrations());

  function registerTouchMigration(): void {
    registerDataMigration({
      id: MIGRATION_ID,
      description: 'snapshot two ObjectId documents and touch them',
      async run(ctx) {
        const docs = await ctx.db.collection('items').find({}).toArray();
        let migrated = 0;
        for (const doc of docs) {
          await ctx.snapshot('items', doc);
          await ctx.db.collection('items').updateOne({ _id: doc._id }, { $set: { touched: true } });
          migrated++;
        }
        return { scanned: docs.length, migrated, skipped: 0, conflicts: 0 };
      },
    });
  }

  it('keeps ObjectId types in snapshot docs and after reverse, and re-captures distinct snapshots on re-apply', async () => {
    const db = new MemDb();
    const id1 = new ObjectId();
    const id2 = new ObjectId();
    db.collection('items').docs.push(
      { _id: id1, name: 'one' },
      { _id: id2, name: 'two' },
    );
    registerTouchMigration();

    const first = await runRegisteredDataMigrations(db.asDb());
    expect(first.ran).toEqual([MIGRATION_ID]);

    const snaps = db.collection('migration_snapshots').docs;
    expect(snaps).toHaveLength(2);
    expect(snaps[0]._id).toContain(id1.toHexString());
    expect(snaps[1]._id).toContain(id2.toHexString());
    expect(snaps[0]._id).not.toContain('[object Object]');
    expect(snaps[0].doc._id).toBeInstanceOf(ObjectId);
    expect(snaps[0].doc_id).toBeInstanceOf(ObjectId);

    const rev = await reverseRegisteredDataMigration(db.asDb(), MIGRATION_ID);
    expect(rev.status).toBe('reverted');
    expect(rev.snapshotsRestored).toBe(2);

    const restored = db.collection('items').docs;
    expect(restored).toHaveLength(2);
    expect(restored.every((d) => d._id instanceof ObjectId)).toBe(true);
    expect(restored.some((d) => d.touched)).toBe(false);

    // Re-apply after the reverse: two distinct snapshots again (the old
    // structuredClone bug collapsed them to one '[object Object]' key).
    registerTouchMigration();
    const second = await runRegisteredDataMigrations(db.asDb());
    expect(second.ran).toEqual([MIGRATION_ID]);
    const snaps2 = db.collection('migration_snapshots').docs;
    expect(snaps2).toHaveLength(2);
    expect(new Set(snaps2.map((s) => s._id)).size).toBe(2);
    expect(snaps2.every((s) => s.doc._id instanceof ObjectId)).toBe(true);
  });
});
